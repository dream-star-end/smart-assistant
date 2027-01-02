import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ChatMessage } from "../chat/model";
import {
  applyServerIncremental,
  isLiveProcessPendingExactTape,
  mergeFullServerWins,
} from "../persist";

function tapeMeta(cmid: string, ordinal: number, orderSeq: number) {
  return {
    _source: "server" as const,
    _clientMessageId: cmid,
    _turnTapeId: "tape-phase-a-fix",
    _turnTapeSha256: "a".repeat(64),
    _turnTapeComplete: true,
    _orderSeq: orderSeq,
    _timelineRecord: true as const,
    _turnTapeOrdinal: ordinal,
  };
}

describe("Phase-A unpublished fallback missing final segment recovery", () => {
  it("keeps missing final segment visible using _visibleHeadFinalSegmentText, preserves usage on s3, stays idempotent across polls, and upgrades cleanly on Phase-B", () => {
    const cmid = "u-missing-s3";
    const user: ChatMessage = {
      id: cmid,
      role: "user",
      text: "帮我排查线上慢查询",
      ts: 1_000,
      _source: "server",
      _orderSeq: 1,
    };
    const s0: ChatMessage = {
      id: "srv-sess-main-t20-s0",
      role: "assistant",
      text: "先检查慢查询日志。",
      ts: 2_000,
      _clientMessageId: cmid,
    };
    const tool1: ChatMessage = {
      id: "live-tool-1",
      role: "tool",
      text: "",
      toolName: "Bash",
      blockId: "tb-1",
      output: "rows=120",
      _completed: true,
      ts: 3_000,
      _clientMessageId: cmid,
    };
    const s1: ChatMessage = {
      id: "srv-sess-main-t20-s1",
      role: "assistant",
      text: "已经定位到两张大表缺少联合索引，继续核对执行计划。",
      ts: 4_000,
      _clientMessageId: cmid,
    };
    const s2Text = "核对完毕，正在整理最终改动建议。";
    const s3Text = "最终结论：已补齐联合索引，P99 延迟从 2.4s 降至 45ms。";
    const fallback: ChatMessage = {
      id: "srv-sess-main-t20-s3",
      role: "assistant",
      text: `${s0.text}\n\n${s1.text}\n\n${s2Text}\n\n${s3Text}`,
      _visibleHeadFinalSegmentText: s3Text,
      ts: 8_000,
      _source: "server",
      _clientMessageId: cmid,
      _turnTapeId: "tape-phase-a-fix",
      _turnTapeSha256: "a".repeat(64),
      _turnTapeComplete: true,
      _orderSeq: 2,
      _timelineRecord: true,
      _displayDegraded: true,
      _displayDegradeReason: "records_unpublished",
      _recordsPending: true,
      usage: { costCredits: "492", totalTokens: 12_000 },
    };

    const poll1 = mergeFullServerWins([user, fallback], [user, s0, tool1, s1], 0, cmid, {
      deletionAuthority: true,
    });
    const visibleAssistants1 = poll1.filter(
      (m) => m.role === "assistant" && !m._hideUnpublishedFallback,
    );
    assert.deepEqual(
      visibleAssistants1.map((m) => [m.id, m.text]),
      [
        ["srv-sess-main-t20-s0", s0.text],
        ["srv-sess-main-t20-s1", s1.text],
        ["srv-sess-main-t20-s3", s3Text],
      ],
    );
    const s3Row1 = poll1.find((m) => m.id === "srv-sess-main-t20-s3");
    assert.equal(s3Row1?._hideUnpublishedFallback, false);
    assert.deepEqual(s3Row1?.usage, { costCredits: "492", totalTokens: 12_000 });
    assert.equal(poll1.find((m) => m.id === "srv-sess-main-t20-s1")?.usage, undefined);

    // Consecutive Phase-A poll & incremental sync must stay idempotent.
    const poll2 = mergeFullServerWins([user, fallback], poll1, 0, cmid, {
      deletionAuthority: true,
    });
    assert.deepEqual(
      poll2
        .filter((m) => m.role === "assistant" && !m._hideUnpublishedFallback)
        .map((m) => [m.id, m.text]),
      [
        ["srv-sess-main-t20-s0", s0.text],
        ["srv-sess-main-t20-s1", s1.text],
        ["srv-sess-main-t20-s3", s3Text],
      ],
    );
    assert.deepEqual(poll2.find((m) => m.id === "srv-sess-main-t20-s3")?.usage, {
      costCredits: "492",
      totalTokens: 12_000,
    });
    assert.equal(poll2.find((m) => m.id === "srv-sess-main-t20-s1")?.usage, undefined);

    const inc = applyServerIncremental(poll2, [fallback], cmid);
    assert.deepEqual(
      inc
        .filter((m) => m.role === "assistant" && !m._hideUnpublishedFallback)
        .map((m) => [m.id, m.text]),
      [
        ["srv-sess-main-t20-s0", s0.text],
        ["srv-sess-main-t20-s1", s1.text],
        ["srv-sess-main-t20-s3", s3Text],
      ],
    );

    // Phase-B exact tape replaces live rows and Phase-A fallback cleanly.
    const phaseBServer: ChatMessage[] = [
      user,
      { id: "srv-sess-main-t20-s0", role: "assistant", text: s0.text, ts: 2_000, ...tapeMeta(cmid, 1, 2) },
      {
        id: "srv-sess-main-t20-tool-1",
        role: "tool",
        text: "",
        toolName: "Bash",
        blockId: "tb-1",
        output: "rows=120",
        _completed: true,
        ts: 3_000,
        ...tapeMeta(cmid, 2, 3),
      },
      { id: "srv-sess-main-t20-s1", role: "assistant", text: s1.text, ts: 4_000, ...tapeMeta(cmid, 3, 4) },
      { id: "srv-sess-main-t20-s2", role: "assistant", text: s2Text, ts: 6_000, ...tapeMeta(cmid, 4, 5) },
      {
        id: "srv-sess-main-t20-s3",
        role: "assistant",
        text: s3Text,
        ts: 8_000,
        usage: { costCredits: "492", totalTokens: 12_000 },
        ...tapeMeta(cmid, 5, 6),
      },
    ];
    const phaseB = mergeFullServerWins(phaseBServer, poll2, 0, cmid, {
      deletionAuthority: true,
    });
    assert.deepEqual(
      phaseB.map((m) => [m.id, m.text]),
      [
        [cmid, user.text],
        ["srv-sess-main-t20-s0", s0.text],
        ["srv-sess-main-t20-tool-1", ""],
        ["srv-sess-main-t20-s1", s1.text],
        ["srv-sess-main-t20-s2", s2Text],
        ["srv-sess-main-t20-s3", s3Text],
      ],
    );
    assert.equal(
      phaseB.some((m) => m._unpublishedFallbackServerText !== undefined || m._recordsPending !== undefined),
      false,
    );
  });

  it("strips already-displayed live prefix on legacy servers without _visibleHeadFinalSegmentText and stays idempotent", () => {
    const cmid = "u-legacy-missing-s3";
    const user: ChatMessage = { id: cmid, role: "user", text: "q", ts: 1, _source: "server", _orderSeq: 1 };
    const s0: ChatMessage = { id: "srv-s0", role: "assistant", text: "第一段分析", ts: 2, _clientMessageId: cmid };
    const tool: ChatMessage = {
      id: "live-t",
      role: "tool",
      text: "",
      toolName: "Bash",
      output: "ok",
      _completed: true,
      ts: 3,
      _clientMessageId: cmid,
    };
    const s1: ChatMessage = { id: "srv-s1", role: "assistant", text: "第二段排查", ts: 4, _clientMessageId: cmid };
    const legacyFallback: ChatMessage = {
      id: "srv-s3",
      role: "assistant",
      text: "第一段分析\n\n第二段排查\n\n第三段整理\n\n最终结论已完成。",
      ts: 10,
      _source: "server",
      _clientMessageId: cmid,
      _turnTapeId: "tape-legacy",
      _turnTapeComplete: true,
      _orderSeq: 2,
      _timelineRecord: true,
      _displayDegraded: true,
      _displayDegradeReason: "records_unpublished",
      usage: { costCredits: "492" },
    };

    const poll1 = mergeFullServerWins([user, legacyFallback], [user, s0, tool, s1], 0, cmid, {
      deletionAuthority: true,
    });
    const s3Row = poll1.find((m) => m.id === "srv-s3");
    assert.equal(s3Row?._hideUnpublishedFallback, false);
    assert.equal(s3Row?.text, "第三段整理\n\n最终结论已完成。");
    assert.deepEqual(s3Row?.usage, { costCredits: "492" });
    assert.equal(poll1.find((m) => m.id === "srv-s1")?.usage, undefined);

    const poll2 = mergeFullServerWins([user, legacyFallback], poll1, 0, cmid, {
      deletionAuthority: true,
    });
    assert.equal(poll2.find((m) => m.id === "srv-s3")?.text, "第三段整理\n\n最终结论已完成。");

    const incEmpty = applyServerIncremental(poll2, [], cmid);
    assert.equal(incEmpty.find((m) => m.id === "srv-s3")?.text, "第三段整理\n\n最终结论已完成。");
  });

  it("still hides covered duplicate fallback blob with different synthetic id and folds usage (INC-20260831)", () => {
    const cmid = "u-covered";
    const user: ChatMessage = { id: cmid, role: "user", text: "q", ts: 1 };
    const a1: ChatMessage = { id: "live-a1", role: "assistant", text: "mid-1", ts: 2, _clientMessageId: cmid };
    const tool: ChatMessage = { id: "live-tool", role: "tool", text: "", toolName: "Bash", ts: 3, _clientMessageId: cmid };
    const a2: ChatMessage = { id: "live-a2", role: "assistant", text: "mid-2", ts: 4, _clientMessageId: cmid };
    const fallback: ChatMessage = {
      id: "answer-1",
      role: "assistant",
      text: "mid-1\n\nmid-2",
      ts: 10,
      _source: "server",
      _clientMessageId: cmid,
      _turnTapeId: "tape-1",
      _turnTapeComplete: true,
      _displayDegraded: true,
      _displayDegradeReason: "records_unpublished",
      usage: { totalTokens: 9 },
    };

    const merged = mergeFullServerWins([user, fallback], [user, a1, tool, a2], 0, cmid, {
      deletionAuthority: true,
    });
    assert.deepEqual(
      merged.filter((m) => !m._hideUnpublishedFallback).map((m) => m.id),
      [cmid, "live-a1", "live-tool", "live-a2"],
    );
    const hidden = merged.find((m) => m.id === "answer-1");
    assert.equal(hidden?._hideUnpublishedFallback, true);
    assert.equal(hidden?.text, "");
    assert.deepEqual(merged.find((m) => m.id === "live-a2")?.usage, { totalTokens: 9 });

    const remerged = mergeFullServerWins([user, fallback], merged, 0, cmid, {
      deletionAuthority: true,
    });
    assert.deepEqual(
      remerged.filter((m) => !m._hideUnpublishedFallback).map((m) => m.id),
      [cmid, "live-a1", "live-tool", "live-a2"],
    );
  });

  it("still keeps same-id final segment live text visible without duplicating (INC-20260903)", () => {
    const cmid = "u-same-id";
    const user: ChatMessage = { id: cmid, role: "user", text: "q", ts: 1 };
    const a1: ChatMessage = { id: "srv-sess-main-t1-s0", role: "assistant", text: "mid-1", ts: 2, _clientMessageId: cmid };
    const tool: ChatMessage = { id: "live-tool", role: "tool", text: "", toolName: "Bash", ts: 3, _clientMessageId: cmid };
    const a2: ChatMessage = { id: "srv-sess-main-t1-s1", role: "assistant", text: "FINAL", ts: 4, _clientMessageId: cmid };
    const fallback: ChatMessage = {
      id: "srv-sess-main-t1-s1",
      role: "assistant",
      text: "mid-1FINAL",
      ts: 10,
      _source: "server",
      _clientMessageId: cmid,
      _turnTapeId: "tape-1",
      _turnTapeComplete: true,
      _orderSeq: 2,
      _timelineRecord: true,
      _displayDegraded: true,
      _displayDegradeReason: "records_unpublished",
      usage: { totalTokens: 9 },
    };

    const merged = mergeFullServerWins([user, fallback], [user, a1, tool, a2], 0, cmid, {
      deletionAuthority: true,
    });
    assert.deepEqual(
      merged.filter((m) => m.role === "assistant" && !m._hideUnpublishedFallback).map((m) => [m.id, m.text]),
      [
        ["srv-sess-main-t1-s0", "mid-1"],
        ["srv-sess-main-t1-s1", "FINAL"],
      ],
    );
    const remerged = mergeFullServerWins([user, fallback], merged, 0, cmid, { deletionAuthority: true });
    assert.deepEqual(
      remerged.filter((m) => m.role === "assistant" && !m._hideUnpublishedFallback).map((m) => m.text),
      ["mid-1", "FINAL"],
    );
  });
});

describe("Phase-B deferred tool stub identity handling", () => {
  it("supersedes sibling tool whose exact displayable tape row already arrived while keeping the deferred tool live copy", () => {
    const cmid = "u-defer-sibling-tool";
    const user: ChatMessage = { id: cmid, role: "user", text: "q", ts: 1, _source: "server", _orderSeq: 1 };
    const liveDeferred: ChatMessage = {
      id: "live-tb-big",
      role: "tool",
      text: "",
      toolName: "Bash",
      blockId: "tb-big",
      output: "huge output",
      _completed: true,
      ts: 2,
      _clientMessageId: cmid,
    };
    const liveNormal: ChatMessage = {
      id: "live-tb-small",
      role: "tool",
      text: "",
      toolName: "Read",
      blockId: "tb-small",
      output: "small output",
      _completed: true,
      ts: 3,
      _clientMessageId: cmid,
    };
    const deferredStub: ChatMessage = {
      id: "tape-tb-big",
      role: "tool",
      text: "",
      toolName: "Bash",
      blockId: "tb-big",
      ts: 2,
      _payloadDeferred: true,
      _payloadBytes: 200_000,
      ...tapeMeta(cmid, 1, 2),
    };
    const exactSmall: ChatMessage = {
      id: "tape-tb-small",
      role: "tool",
      text: "",
      toolName: "Read",
      blockId: "tb-small",
      output: "small output",
      _completed: true,
      ts: 3,
      ...tapeMeta(cmid, 2, 3),
    };
    const exactAssistant: ChatMessage = {
      id: "tape-as",
      role: "assistant",
      text: "done",
      ts: 4,
      ...tapeMeta(cmid, 3, 4),
    };
    const authority = [user, deferredStub, exactSmall, exactAssistant];

    // Live copy of deferred tool stays pending; live copy of already-arrived small tool does not.
    assert.equal(isLiveProcessPendingExactTape(liveDeferred, authority), true);
    assert.equal(isLiveProcessPendingExactTape(liveNormal, authority), false);

    // Incremental merge must not double-keep live-tb-small alongside tape-tb-small.
    const inc = applyServerIncremental([user, liveDeferred, liveNormal], authority, cmid);
    assert.deepEqual(
      inc.filter((m) => m.blockId === "tb-small").map((m) => m.id),
      ["tape-tb-small"],
    );
    assert.equal(inc.some((m) => m.id === "live-tb-big"), true);

    // Full merge replaces live-tb-small with tape-tb-small cleanly.
    const full = mergeFullServerWins(authority, [user, liveDeferred, liveNormal], 0, cmid, {
      deletionAuthority: true,
    });
    assert.deepEqual(
      full.filter((m) => m.blockId === "tb-small").map((m) => m.id),
      ["tape-tb-small"],
    );
  });
});
