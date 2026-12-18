import type { MediaGenerationJob } from "@openclaude/protocol/mediaGeneration";
import {
  SessionStore,
  type StoredPendingDispatch,
  type StoredSession,
} from "../../src/lib/persist";
import {
  EXPECTED_TIMELINE_ROLES,
  REPLAY_MARKERS,
} from "../fixtures/turnReplay";

declare global {
  interface Window {
    __OC_TIMELINE_LIFECYCLE_V1?: string;
    __OC_TIMELINE_LIFECYCLE_SHADOW_FORCE?: boolean;
    __sends: Array<{ text: string; mediaCount: number }>;
    __uploads: string[];
    __composerStops: number;
    __setComposerState: (busy: boolean, stopping: boolean) => void;
    __lazyTimeline: {
      userFetches: number;
      tapeFetches: number;
      userContinuation: null | {
        id: string;
        text: string;
        modelText?: string;
        retryFilename?: string;
        continuationText: string;
      };
      tapeFetch: null | { tapeId: string; ordinal: number; recordId: string; role: string };
    };
    __scrollTimeline: {
      calls: string[];
      mergedPages: number;
      messageCount: number;
      loading: boolean;
      anchor: null | {
        key: string;
        top: number;
        dataIndex: string | null;
        scrollTop: number;
        scrollHeight: number;
      };
    };
    __archiveTimeline: {
      calls: number;
      mergedPages: number;
      messageCount: number;
      anchor: null | { key: string; top: number };
    };
    __paintAnchor: {
      following: boolean;
      armSticky: () => void;
      mark: () => void;
      userScrollBy: (delta: number) => void;
      snapshot: () => {
        following: boolean;
        key: string | null;
        top: number | null;
        scrollTop: number;
        scrollHeight: number;
        clientHeight: number;
        paintCount: number;
        windowCount: number;
        spacerTop: number;
      };
      rowTop: (key: string) => number | null;
      growAboveViewport: (deltaPx: number) => boolean;
      /** T60:向真实 MessageList 尾部追加一条 user 行(模拟离底后新发送),返回其 virtual key。 */
      appendUserRow: (text: string) => string;
    };
    __mountPaintProbes: () => void;
    /** T61:刷新形态(sending=false)HUD + 畸形 agent-group 行的真实 MessageList 探针。 */
    __mountHudProbe: () => void;
    /** T67: process cards sitting before their owner user self-heal in merge/restore. */
    __mountProcessCardOwnerProbe: () => void;
    __processCardOwner: {
      sortIds: string[];
      repairedIds: string[];
      mergeIds: string[];
      incrementalIds: string[];
      cachedIds: string[];
      cacheReloadIds: string[];
      recoverIds: string[];
      missingOwnerIds: string[];
      serverTapeIds: string[];
      nextUserBoundIds: string[];
      cleanUnchanged: boolean;
      idempotent: boolean;
    };
    __estimateAnchor: {
      following: boolean;
      armSticky: () => void;
      mark: () => void;
      userScrollBy: (delta: number) => void;
      snapshot: () => {
        following: boolean;
        key: string | null;
        top: number | null;
        scrollTop: number;
        scrollHeight: number;
        clientHeight: number;
        paintCount: number;
        windowCount: number;
        spacerTop: number;
      };
      rowTop: (key: string) => number | null;
      growAboveViewport: (deltaPx: number) => boolean;
    };
    __askQuestion: { responses: unknown[] };
    __messageQuote: {
      sends: Array<{
        text: string;
        replyTo?: { messageId: string; role: "user" | "assistant"; text: string };
      }>;
    };
    __errorUxContinuations: Array<{ sourceId: string; text: string; displayText: string }>;
    __mountAskQuestion: () => void;
    __completeTimelineThinking: () => void;
    /** fixture 的精确文本标记与期望顺序,供 run.mjs 读取 —— 断言常量不在两处各写一份。 */
    __replayFixture: {
      markers: Record<string, string>;
      expectedRoles: readonly string[];
    };
    /** T21 真 WS 帧 replay 驱动面(见文件末尾 ReplayTimelineProbe)。 */
    __replay: {
      /** 客户端经真 socket 实际发出的 wire 帧原文(含 hello / inbound.message)。 */
      sent: string[];
      /** socket 判定的会话忙态(sending),即 MessageList 收到的 sending prop。 */
      sending: boolean;
      /** 已渲染的时间线条目(顺序即虚拟列表顺序)。 */
      rows: Array<{ role: string; id: string }>;
    };
    __replayDrive: {
      /** relay 就绪 → 排空离线队列 → 真发 inbound.message。返回该次发送的 clientMessageId。 */
      openTurn: () => Promise<string>;
      /** 推入下一帧 outbound.message;返回已推入的帧数。 */
      pushNextFrame: () => number;
      /** 剩余帧一次推完。 */
      pushRemainingFrames: () => number;
      frameCount: () => number;
      /** Push the real retry-status frame for the current in-flight turn. */
      pushRetryStatus: () => void;
      /** Push the explicit blocking-human turn status. */
      pushWaitingForUserStatus: () => void;
      /** Push an engine cold-start phase status for the in-flight turn. */
      pushEngineStartupStatus: (status: "engine_starting" | "engine_resuming") => void;
      /** Push the gateway model-thinking keepalive (working, detail=thinking) or its null reset. */
      pushModelThinking: (active: boolean) => void;
      /** Shift the in-flight turn's clock back by ms (page backgrounded, no frames). */
      ageTurnClock: (ms: number) => void;
      /** Push the bridge hello snapshot for an open dispatch (meta.detached). */
      pushDetachedSnapshot: (status: null | "engine_starting") => void;
      /** Complete the same turn with a live text block plus final terminator. */
      pushRetrySuccess: () => void;
      /** Reproduce page1 → WS N → page2(N) during durable journal hydration. */
      runDurableOverlap: () => Promise<{
        markers: { thinking: string; toolCommand: string; toolOutput: string; answer: string };
        thinkingCount: number;
        toolCount: number;
        answerCount: number;
        cursor: number;
        requests: string[];
      }>;
      /** Reload mid-turn: the tape-commit completion lands while the snapshot catch-up is still paging (INC-20261015-RESUME-REPLAY-LAG). */
      runResumeReplayCompletion: () => Promise<{
        settledMs: number | null;
        syncCalls: number;
        textLength: number;
        expectedLength: number;
        domStartCount: number;
        domEndCount: number;
      }>;
      /** Long answer (>1024 live deltas) replayed by a durable reset (INC-20261015-LIVE-FENCE-TRIM-REPLAY). */
      runLongAnswerFenceReplay: () => Promise<{
        deltas: number;
        firstLength: number;
        replayLength: number;
        startCount: number;
        endCount: number;
        domStartCount: number;
        domEndCount: number;
      }>;
      /** Replay a cold refresh spanning two container frameSeq generations. */
      runDurableGenerationReset: () => Promise<{
        markers: { oldProcess: string; currentProcess: string; currentAnswer: string };
        oldProcessCount: number;
        currentProcessCount: number;
        currentAnswerCount: number;
        cursor: number;
        requests: string[];
      }>;
      /** Replay the two production error shapes through durable hydration. */
      runDurableErrorReplay: () => Promise<{
        stopErrorCode?: string;
        stopErrorText?: string;
        stopReports: number;
        stopSyncs: number;
        stopStatusCount: number;
        stopAlertCount: number;
        stopRetryCount: number;
        stopCancelledCopyCount: number;
        historicalReports: number;
        historicalSyncs: number;
        historicalDecision: boolean;
      }>;
      /** Phase-A unpublished + empty live-units reset must keep thinking/tool/plan. */
      runPhaseAEmptyUnitsReset: () => Promise<{
        sending: boolean;
        roles: string[];
        thinkingId?: string;
        toolId?: string;
        planId?: string;
        unpublished: boolean;
      }>;
      /** Phase-A unpublished + interleaved live assistant fragments + empty reset. */
      runPhaseAInterleavedAssistantReset: () => Promise<{
        sending: boolean;
        ids: string[];
        unpublished: boolean;
        a1Text?: string;
        a2Text?: string;
        fallbackText?: string;
      }>;
      /** Phase-A fallback whose id equals the last live assistant segment id
       *  (visible_head.messageId = …-sK). INC-20260903-TURNEND-LAST-SEGMENT-FLASH */
      runPhaseALastSegmentIdCollision: () => Promise<{
        sending: boolean;
        visibleAssistant: Array<{ id: string; text: string }>;
        unpublishedRowText?: string;
        unpublishedRowHidden: boolean;
      }>;
      /** Phase-B lands the same-id final segment as a `_payloadDeferred` stub
       *  (INC-20260905-TURNEND-DEFERRED-STUB-SWALLOW). mode="deferred" stops in
       *  the stub window; mode="exact" continues until the real record arrives. */
      runPhaseBDeferredLastSegmentIdCollision: (
        mode: "deferred" | "exact",
      ) => Promise<{
        sending: boolean;
        visibleAssistant: Array<{ id: string; text: string }>;
        lastSegmentText?: string;
        lastSegmentDeferred: boolean;
        lastSegmentHelperText?: string;
        helperFieldGone: boolean;
      }>;
      /** Phase-B deferred agent-group stub + empty live-units reset must keep live agent-group. */
      runPhaseBDeferredAgentGroupReset: () => Promise<{
        sending: boolean;
        roles: string[];
        liveAgentGroupId?: string;
        deferredAgentGroupId?: string;
        tapeThinkingId?: string;
        liveThinkingKept: boolean;
        unpublished: boolean;
        payloadBytes?: number;
      }>;
      /** T56: two thinking segments split by a tool keep distinct identities. */
      runShadowTwoThinkingExact: () => Promise<{
        thinkingIds: string[];
        thinkingKeys: string[];
        merged: boolean;
        shadowMismatch: number;
        liveUnitsMismatch: number;
      }>;
      /** T57: permission survives projector/shadow on empty live-units reset. */
      runShadowPermissionReset: () => Promise<{
        permissionKeptOld: boolean;
        permissionKeptProjected: boolean;
        projectedLifecycle: string;
        shadowEntry: string;
        /** shadow diff 对 permission 身份:无 mismatch(新旧一致保留)或 newKeep=true 都算投影器保留。 */
        shadowNewKeep: boolean;
        shadowAgreed: boolean;
      }>;
      /** T58: dual-slot 1MiB×6, out-of-order epoch, four-entry shadow stats. */
      runShadowDualSlotAndEpoch: () => Promise<{
        dualSlotLive: number;
        dualSlotStubs: number;
        outOfOrderText: string;
        exactAfterRange: number;
        entriesSampled: string[];
        p95TotalMs: number;
      }>;
      /** Persist displayText stays user original while _modelText keeps the paper hint. */
      runPaperHintUserBubble: () => Promise<{
        text: string;
        modelText?: string;
      }>;
      /** T51: frontend Weibo error copy tells the agent to rescan / use text-only. */
      runWeiboErrorGuidance: () => Promise<{
        actionFailed: string;
        loginExpired: string;
        mediaUpload: string;
      }>;
    };
    /** T23 会话内切模型:候选项展示名与 id 的单一权威(run.mjs 从页面读回)。 */
    __modelFixture: {
      markers: Record<string, string>;
      ids: Record<string, string>;
    };
    /** T23 ModelSelector.onSelect 真实收到的 model id(顺序即点击顺序)。 */
    __modelPicks: string[];
    __runPendingDispatchJournalProbe: () => Promise<{
      survivedStaleWrite: boolean;
      resistedResurrection: boolean;
    }>;
    __pushMediaJob: (job: MediaGenerationJob) => void;
    __openMediaTask: (open: boolean) => void;
    __rerenderUnreadProbe: () => void;
    __completeUnreadProbe: () => void;
  }
}

export function initHarnessWindowGlobals(): void {
  window.__sends = [];
  window.__uploads = [];
  window.__composerStops = 0;
  window.__setComposerState = () => {};
  window.__lazyTimeline = { userFetches: 0, tapeFetches: 0, userContinuation: null, tapeFetch: null };
  window.__scrollTimeline = {
    calls: [],
    mergedPages: 0,
    messageCount: 0,
    loading: false,
    anchor: null,
  };
  window.__archiveTimeline = { calls: 0, mergedPages: 0, messageCount: 0, anchor: null };
  window.__mountPaintProbes = () => {};
  window.__paintAnchor = {
    following: true,
    armSticky: () => {},
    mark: () => {},
    userScrollBy: () => {},
    snapshot: () => ({
      following: true,
      key: null,
      top: null,
      scrollTop: 0,
      scrollHeight: 0,
      clientHeight: 0,
      paintCount: 0,
      windowCount: 0,
      spacerTop: 0,
    }),
    rowTop: () => null,
    growAboveViewport: () => false,
    appendUserRow: () => "",
  };
  window.__mountHudProbe = () => {};
  window.__mountProcessCardOwnerProbe = () => {};
  window.__processCardOwner = {
    sortIds: [],
    repairedIds: [],
    mergeIds: [],
    incrementalIds: [],
    cachedIds: [],
    cacheReloadIds: [],
    recoverIds: [],
    missingOwnerIds: [],
    serverTapeIds: [],
    nextUserBoundIds: [],
    cleanUnchanged: false,
    idempotent: false,
  };
  window.__estimateAnchor = {
    following: true,
    armSticky: () => {},
    mark: () => {},
    userScrollBy: () => {},
    snapshot: () => ({
      following: true,
      key: null,
      top: null,
      scrollTop: 0,
      scrollHeight: 0,
      clientHeight: 0,
      paintCount: 0,
      windowCount: 0,
      spacerTop: 0,
    }),
    rowTop: () => null,
    growAboveViewport: () => false,
  };
  window.__askQuestion = { responses: [] };
  window.__messageQuote = { sends: [] };
  window.__errorUxContinuations = [];
  window.__mountAskQuestion = () => {};
  window.__completeTimelineThinking = () => {};
  window.__replayFixture = {
    markers: { ...REPLAY_MARKERS },
    expectedRoles: EXPECTED_TIMELINE_ROLES,
  };
  window.__replay = { sent: [], sending: false, rows: [] };
  window.__modelPicks = [];
  window.__replayDrive = {
    openTurn: async () => {
      throw new Error("replay probe 未挂载");
    },
    pushNextFrame: () => 0,
    pushRemainingFrames: () => 0,
    frameCount: () => 0,
    pushRetryStatus: () => {},
    pushWaitingForUserStatus: () => {},
    pushEngineStartupStatus: () => {},
    pushModelThinking: () => {},
    ageTurnClock: () => {},
    pushDetachedSnapshot: () => {},
    pushRetrySuccess: () => {},
    runDurableOverlap: async () => {
      throw new Error("durable overlap probe 未挂载");
    },
    runDurableGenerationReset: async () => {
      throw new Error("durable generation-reset probe 未挂载");
    },
    runLongAnswerFenceReplay: async () => {
      throw new Error("long-answer fence probe 未挂载");
    },
    runResumeReplayCompletion: async () => {
      throw new Error("resume replay completion probe 未挂载");
    },
    runDurableErrorReplay: async () => {
      throw new Error("durable error replay probe 未挂载");
    },
    runPhaseAEmptyUnitsReset: async () => {
      throw new Error("phase-a empty units reset probe 未挂载");
    },
    runPhaseAInterleavedAssistantReset: async () => {
      throw new Error("phase-a interleaved assistant reset probe 未挂载");
    },
    runPhaseALastSegmentIdCollision: async () => {
      throw new Error("phase-a last-segment id collision probe 未挂载");
    },
    runPhaseBDeferredLastSegmentIdCollision: async () => {
      throw new Error("phase-b deferred last-segment id collision probe 未挂载");
    },
    runPhaseBDeferredAgentGroupReset: async () => {
      throw new Error("phase-b deferred agent-group reset probe 未挂载");
    },
    runShadowTwoThinkingExact: async () => {
      throw new Error("shadow two-thinking probe 未挂载");
    },
    runShadowPermissionReset: async () => {
      throw new Error("shadow permission reset probe 未挂载");
    },
    runShadowDualSlotAndEpoch: async () => {
      throw new Error("shadow dual-slot/epoch probe 未挂载");
    },
    runPaperHintUserBubble: async () => {
      throw new Error("paper-hint user bubble probe 未挂载");
    },
    runWeiboErrorGuidance: async () => {
      throw new Error("weibo error guidance probe 未挂载");
    },
  };
  window.__runPendingDispatchJournalProbe = async () => {
    const userId = `browser-journal-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const first = new SessionStore(userId);
    const stale = new SessionStore(userId);
    const session: StoredSession = {
      id: "browser-journal-session",
      agentId: "main",
      title: "fresh",
      messages: [],
      createdAt: 1,
      lastAt: 1,
    };
    const pending: StoredPendingDispatch = {
      msgId: "browser-journal-message",
      enqueuedAt: 2,
      payload: {
        type: "inbound.message",
        idempotencyKey: "web:browser-journal-message:0",
        channel: "webchat",
        peer: { id: session.id, kind: "dm" },
        agentId: "main",
        clientMessageId: "browser-journal-message",
        content: { text: "EXACT_BROWSER_JOURNAL_PAYLOAD" },
        ts: 2,
      },
    };

    await first.putSessionDurably(session);
    await first.putPendingDispatch(session.id, pending);
    await stale.putSessionDurably({ ...session, title: "stale-without-journal" });
    const survivedStaleWrite =
      (await first.getAllForHydration())[0]?._pendingDispatches?.[0]?.msgId === pending.msgId;

    await first.deletePendingDispatch(session.id, pending.msgId);
    await stale.putSessionDurably({ ...session, _pendingDispatches: [pending] });
    const resistedResurrection =
      (await first.getAllForHydration())[0]?._pendingDispatches === undefined;

    await first.wipe();
    stale.close();
    return { survivedStaleWrite, resistedResurrection };
  };
}
