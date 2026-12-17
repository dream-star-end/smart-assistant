import { registerDomainViews } from "../src/hooks/domainViews";
import { registerUiToMarkdownLoader } from "../src/lib/iuiPlainText";
import { ToolCardPolishProbe } from "./tool-card-polish-probe";
// browser-tests 挂载壳:在真浏览器里 mount **真实 Composer**(非复刻结构),
// 由 run.mjs 用受信点击驱动断言。背景(2026-07-18 附件事故):jsdom 的 label
// 激活查找走 ownerDocument 而非 tree scope、fireEvent 非受信不触发同步 flush,
// "点击→选择器弹出"这类交互契约在 jsdom 里物理上测不出真实结果,必须真浏览器。
//
// stub 原则:只 stub 网络/宿主副作用(上传/发送/目标提交),不 stub 任何 UI 结构;
// onUpload 立即 resolve → 附件 chip 无后端也能走到 done 态,CI 零外部依赖。
import {
  StrictMode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { createRoot } from "react-dom/client";
import { Composer } from "../src/components/Composer";
import { SettingsCenter } from "../src/components/SettingsCenter";
import { Sidebar } from "../src/components/Sidebar";
import { CommunityTutorials } from "../src/components/tutorials/CommunityTutorials";
import { MessageFeedbackDialog } from "../src/components/chat/MessageFeedbackDialog";
import { TurnCostReminder } from "../src/components/chat/TurnCostReminder";
import { MemoryWorkspaceView } from "../src/components/manage/MemoryWorkspaceView";
import { MediaTaskCenter } from "../src/components/MediaTaskCenter";
import { Markdown } from "../src/components/Markdown";
import { MessageList, MessageRenderer } from "../src/components/MessageRenderer";
import { SessionTimelineBoundary } from "../src/components/SessionTimelineBoundary";
import { extractLatestTodos, PinnedTaskTracker } from "../src/components/chat/PinnedTaskTracker";
import ocv570TimelineFixture from "../src/components/chat/__fixtures__/ocv5-70-timeline-repro.json";
import { createStickToBottomController } from "../src/lib/chat/stickToBottom";
import { ModelSelector } from "../src/components/ModelSelector";
import { ToolCard } from "../src/components/ToolCard";
import { TeamPanel } from "../src/components/chat/TeamPanel";
import { ConnectorsTab } from "../src/components/settings/ConnectorsTab";
import { connectorErrorText } from "../src/lib/connectors";
import { ToastProvider, TooltipProvider } from "../src/components/ui";
import {
  captureVisibleVirtualRowAnchor,
  correctToVisibleVirtualRowAnchor,
  restoreVisibleVirtualRowAnchor,
} from "../src/lib/chat/archivePaging";
import {
  applyServerIncremental,
  mergeFullServerWins,
  mergeTimelineHistoryPage,
  SessionStore,
  stableSortByTs,
  type StoredPendingDispatch,
  type StoredSession,
} from "../src/lib/persist";
import { type ChatMessage, isTurnDetached } from "../src/lib/chat/model";
import type { MediaRef } from "../src/lib/chat/frames";
import type { User } from "../src/lib/types";
import type { MediaGenerationJob } from "@openclaude/protocol/mediaGeneration";
import { EPOCH_BAND, packEpoch, timelineIdentity } from "@openclaude/protocol/browser";
import { repairPostFinalProcessOrder } from "../src/lib/chat/order";
import { identityOf, lifecycleOf, projectTimeline } from "../src/lib/timeline/projectLifecycle";
import {
  getShadowStats,
  lastShadowFor,
  resetShadowStatsForTests,
} from "../src/lib/timeline/shadowLifecycle";
import { createMemoryAuthSession } from "../src/lib/authSession";
import { ChatSocket, exactUserReplayPayload, type ChatSocketDeps } from "../src/lib/chat/socket";
import { manualTaskContinuationSource, taskContinuationPrompt } from "../src/lib/chat/manualTaskContinuation";
import { useSessionList } from "../src/hooks/useSessionList";
import { useUnreadSessions } from "../src/hooks/useUnreadSessions";
import { TUTORIAL_CASE_BY_ID } from "../src/lib/tutorialCaseCatalog";
import type { UseChatSocket } from "../src/hooks/useChatSocket";
import {
  admittedAckFrame,
  EXPECTED_TIMELINE_ROLES,
  relayReadyFrame,
  REPLAY_AGENT_ID,
  REPLAY_MARKERS,
  REPLAY_SESSION_ID,
  legacyRetryStatusFrame,
  replayTurnFrames,
} from "./fixtures/turnReplay";

registerDomainViews({
  Markdown,
  media: () => import("../src/components/chat/media"),
  messages: () => Promise.resolve({ MessageList, MessageRenderer }),
  cards: () => import("../src/components/chat/cards"),
  toolCard: () => import("../src/components/chat/toolCardSlot"),
  bodies: () => import("../src/components/tool/bodies"),
  imageViewer: () => import("../src/components/ImageViewer"),
  deliverable: () => import("../src/components/chat/DeliverableRichPreview"),
  liveBrowser: () => import("../src/components/chat/LiveBrowserStage"),
  iui: () => import("../src/components/iui/IuiBlock"),
  swarm: () => import("../src/components/chat/SwarmViews"),
  agentGroup: () => import("../src/components/chat/AgentGroupCard"),
  processList: () => import("../src/components/chat/delegateProcessList"),
  team: () => Promise.resolve({ TeamPanel }),
  delegates: () => import("../src/components/chat/PinnedDelegateTracker"),
  tasks: () => Promise.resolve({ PinnedTaskTracker }),
  org: () => import("../src/components/org/CreateOrgWizard"),
  memory: () => Promise.resolve({ MemoryWorkspaceView }),
  publish: () => import("../src/components/publish"),
} as never);
registerUiToMarkdownLoader(() =>
  import("../src/components/iui/toMarkdown").then((m) => m.uiFencesToMarkdown),
);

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

const mediaTaskAuth = createMemoryAuthSession(() => {}, "browser-media-token");
const connectorsAuth = createMemoryAuthSession(() => {}, "browser-connectors-token");
const memoryAuth = createMemoryAuthSession(() => {}, "browser-memory-token");
const codingRouteProbe = document.createElement("div");
codingRouteProbe.id = "coding-assistant-route-root";
codingRouteProbe.dataset.testid = "coding-assistant-route-probe";
codingRouteProbe.textContent = `CODING_ASSISTANT_ROUTE:${TUTORIAL_CASE_BY_ID["coding-swe-bench-fix"].suggestion.modelId}`;
document.body.appendChild(codingRouteProbe);

const communityTutorialAuth = createMemoryAuthSession(() => {}, "browser-community-token");

createRoot(document.getElementById("community-tutorial-root")!).render(
  <StrictMode>
    <TooltipProvider>
      <ToastProvider>
        <CommunityTutorials auth={communityTutorialAuth} />
      </ToastProvider>
    </TooltipProvider>
  </StrictMode>,
);

createRoot(document.getElementById("memory-report-root")!).render(
  <StrictMode>
    <TooltipProvider>
      <ToastProvider>
        <MemoryWorkspaceView
          embedded
          auth={memoryAuth}
          agentId="main"
          agents={[{ id: "main", name: "全能助手" }]}
        />
      </ToastProvider>
    </TooltipProvider>
  </StrictMode>,
);

createRoot(document.getElementById("connectors-root")!).render(
  <StrictMode><ConnectorsTab auth={connectorsAuth} /></StrictMode>,
);

function MediaTaskProbe() {
  const [liveJob, setLiveJob] = useState<MediaGenerationJob | null>(null);
  const [open, setOpen] = useState(false);
  window.__pushMediaJob = setLiveJob;
  window.__openMediaTask = setOpen;
  return (
    <MediaTaskCenter
      open={open}
      auth={mediaTaskAuth}
      liveJob={liveJob}
      onOpenChange={setOpen}
    />
  );
}

createRoot(document.getElementById("media-task-root")!).render(
  <StrictMode><MediaTaskProbe /></StrictMode>,
);

const uploadStub = async (file: File): Promise<MediaRef> => {
  window.__uploads.push(file.name);
  return { kind: "file", url: "https://stub.invalid/browser-test", filename: file.name };
};

function ComposerProbe() {
  const [state, setState] = useState({ busy: false, stopping: false });
  window.__setComposerState = (busy, stopping) => setState({ busy, stopping });
  return (
    <>
      {state.busy && <TurnCostReminder credits="731" />}
      <Composer
        onSend={(text, media) => {
          window.__sends.push({ text, mediaCount: media?.length ?? 0 });
        }}
        busy={state.busy}
        stopping={state.stopping}
        onStop={() => { window.__composerStops += 1; }}
        onUpload={uploadStub}
        onSetGoal={async () => {}}
        onGoalAction={async () => {}}
      />
    </>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode><ComposerProbe /></StrictMode>,
);

const feedbackAuth = createMemoryAuthSession(() => {}, "browser-feedback-token");
function FeedbackProbe() {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLElement | null>(null);
  return (
    <>
      <button
        type="button"
        onClick={(event) => {
          triggerRef.current = event.currentTarget;
          setOpen(true);
        }}
      >
        打开消息反馈
      </button>
      <MessageFeedbackDialog
        open={open}
        onOpenChange={setOpen}
        auth={feedbackAuth}
        sessionId="browser-session"
        context={{
          traceId: "browser-trace",
          messageId: "browser-message",
          role: "assistant",
          errorCode: null,
          textPreview: "BROWSER_FEEDBACK_EXCERPT",
        }}
        returnFocus={triggerRef.current}
      />
    </>
  );
}

createRoot(document.getElementById("feedback-root")!).render(
  <StrictMode><FeedbackProbe /></StrictMode>,
);

type QuoteProbe = {
  messageId: string;
  role: "user" | "assistant";
  text: string;
};

const quoteAssistant: ChatMessage = {
  id: "assistant-quote-probe",
  role: "assistant",
  text: "这是需要被引用的完整回答",
  ts: 1,
};

function MessageQuoteProbe() {
  const [replyTo, setReplyTo] = useState<QuoteProbe | null>(null);
  return (
    <>
      <MessageRenderer
        message={quoteAssistant}
        sig="assistant-quote-probe"
        isLast
        sending={false}
        inActiveTurn
        turnFinalAssistant
        cb={{
          onQuote: (message: ChatMessage) => setReplyTo({
            messageId: message.id,
            role: message.role as "user" | "assistant",
            text: message.text,
          }),
        } as never}
        onRespondPermission={() => {}}
      />
      <Composer
        {...({
          onSend: (text: string, _media?: MediaRef[], quote?: QuoteProbe) => {
            window.__messageQuote.sends.push({
              text,
              ...(quote ? { replyTo: quote } : {}),
            });
          },
          replyTo,
          onCancelReply: () => setReplyTo(null),
        } as React.ComponentProps<typeof Composer>)}
      />
    </>
  );
}

createRoot(document.getElementById("message-quote-root")!).render(
  <StrictMode><MessageQuoteProbe /></StrictMode>,
);

const errorUxUser: ChatMessage = {
  id: "browser-error-ux-user",
  role: "user",
  text: "你是什么模型",
  ts: 1,
  status: "error",
};
const errorUxAssistant: ChatMessage = {
  id: "browser-error-ux-assistant",
  role: "assistant",
  text: "",
  ts: 2,
  _errorCode: "codex_route_unavailable",
  _clientMessageId: errorUxUser.id,
};

createRoot(document.getElementById("error-ux-root")!).render(
  <StrictMode>
    <MessageList
      messages={[errorUxUser, errorUxAssistant]}
      sending={false}
      cb={{
        resolveInterruptedContinuation: (error) => manualTaskContinuationSource([errorUxUser, errorUxAssistant], error),
        onContinueInterrupted: (error) => {
          const source = manualTaskContinuationSource([errorUxUser, errorUxAssistant], error);
          if (!source) throw new Error("missing original task context");
          window.__errorUxContinuations.push({ sourceId: source.id,
            text: taskContinuationPrompt(exactUserReplayPayload(source).text), displayText: "继续" });
        },
      }}
      onRespondPermission={() => {}}
    />
  </StrictMode>,
);

// T45: 只用服务端会回显的字段（_errorCode / usage / _displayDegradeReason）。
// 没有客户端专有标记 —— 刷新 / server-wins 后仍是这个形状。
const stoppedTurnUser: ChatMessage = {
  id: "browser-stopped-user",
  role: "user",
  text: "long running task",
  ts: 1,
  status: "sent",
  _source: "server",
};
const stoppedTurnThinking: ChatMessage = {
  id: "browser-stopped-thinking",
  role: "thinking",
  text: "**Inspect** look at the repo",
  ts: 2,
  _source: "server",
  _clientMessageId: stoppedTurnUser.id,
};
const stoppedTurnAssistant: ChatMessage = {
  id: "browser-stopped-assistant",
  role: "assistant",
  text: "已经写出的部分回答，包含结论草稿。",
  ts: 3,
  _source: "server",
  _errorCode: "USER_CANCELLED",
  _clientMessageId: stoppedTurnUser.id,
  usage: { traceId: "req-stopped-turn-display", costCredits: "4096" },
};
const unpublishedTurnUser: ChatMessage = {
  id: "browser-unpublished-user",
  role: "user",
  text: "another long task",
  ts: 10,
  status: "sent",
  _source: "server",
};
const unpublishedTurnAssistant: ChatMessage = {
  id: "browser-unpublished-assistant",
  role: "assistant",
  text: "",
  ts: 11,
  _source: "server",
  _errorCode: "USER_CANCELLED",
  _clientMessageId: unpublishedTurnUser.id,
  _displayDegraded: true,
  _displayDegradeReason: "records_unpublished",
  usage: { traceId: "req-unpublished-window", costCredits: "256" },
};

createRoot(document.getElementById("stopped-turn-root")!).render(
  <StrictMode>
    <MessageList
      messages={[
        stoppedTurnUser,
        stoppedTurnThinking,
        stoppedTurnAssistant,
        unpublishedTurnUser,
        unpublishedTurnAssistant,
      ]}
      sending={false}
      cb={{}}
      onRespondPermission={() => {}}
    />
  </StrictMode>,
);

const activeAskQuestion: ChatMessage = {
  id: "active-ask-question",
  role: "permission",
  text: "AskUserQuestion",
  // 待审批 permission 卡的自动弹框有存活上界(PermissionCard 的 PENDING_PERMISSION_TTL_MS:
  // 超过服务端 TTL 的未决卡按孤儿处理、不再自动弹),故这里必须给新鲜时间戳,
  // 否则测的就不是「活动 turn 中的待答问答」这个真实场景。
  ts: Date.now(),
  toolName: "AskUserQuestion",
  requestId: "ask-active-r1",
  inputJson: {
    questions: [
      {
        header: "画面风格",
        question: "画面风格选哪种?",
        multiSelect: false,
        options: [
          { label: "仿古画卷2.5D", description: "推荐，接近原画美感" },
          { label: "全3D低多边形", description: "偏现代游戏风格" },
        ],
      },
    ],
  },
  _resolved: false,
};

window.__mountAskQuestion = () => {
  createRoot(document.getElementById("ask-question-root")!).render(
    <StrictMode>
      <MessageRenderer
        message={activeAskQuestion}
        sig="active-ask-question"
        isLast
        sending
        inActiveTurn
        cb={{}}
        onRespondPermission={(response) => window.__askQuestion.responses.push(response)}
      />
    </StrictMode>,
  );
};

const deferredUser: ChatMessage = {
  id: "deferred-user-probe",
  role: "user",
  text: "",
  ts: 1,
  status: "error",
  _payloadDeferred: true,
  _userPayloadDeferred: true,
  _payloadBytes: 5_000_000,
  _payloadSha256: "a".repeat(64),
  _deferredRetryEligible: true,
};
const exactUser: ChatMessage = {
  id: deferredUser.id,
  role: "user",
  text: "EXACT_DEFERRED_USER_MARKER",
  ts: 1,
  _modelText: "EXACT_MODEL_VISIBLE_PROMPT",
  _retryMedia: [{ kind: "file", url: "https://stub.invalid/exact", filename: "exact-retry.txt" }],
};

createRoot(document.getElementById("timeline-user-root")!).render(
  <StrictMode>
    <MessageRenderer
      message={deferredUser}
      sig="deferred-user-probe"
      isLast
      sending={false}
      inActiveTurn
      cb={{
        onFetchUserMessagePayload: async () => {
          window.__lazyTimeline.userFetches += 1;
          return [exactUser];
        },
        onContinueInterrupted: (message) => {
          const payload = exactUserReplayPayload(message);
          window.__lazyTimeline.userContinuation = {
            id: message.id,
            text: message.text,
            modelText: message._modelText,
            retryFilename: message._retryMedia?.[0]?.filename,
            continuationText: taskContinuationPrompt(payload.text),
          };
        },
      }}
      onRespondPermission={() => {}}
    />
  </StrictMode>,
);

const deferredAgentRecord: ChatMessage = {
  id: "deferred-tool-probe",
  role: "tool",
  text: "",
  ts: 2,
  _payloadDeferred: true,
  _payloadBytes: 5_000_000,
  _payloadSha256: "b".repeat(64),
  _turnTapeId: "tape-browser-probe",
  _recordOrdinal: 7,
};
const exactAgentRecord: ChatMessage = {
  id: deferredAgentRecord.id,
  role: "tool",
  text: "",
  ts: 2,
  toolName: "Bash",
  inputJson: { command: "printf exact" },
  output: "EXACT_AGENT_PROCESS_MARKER",
  _completed: true,
};

createRoot(document.getElementById("timeline-agent-root")!).render(
  <StrictMode>
    <MessageRenderer
      message={deferredAgentRecord}
      sig="deferred-tool-probe"
      isLast
      sending={false}
      inActiveTurn
      cb={{
        onFetchTapeRecordPayload: async (tapeId, ordinal, expected) => {
          window.__lazyTimeline.tapeFetches += 1;
          window.__lazyTimeline.tapeFetch = {
            tapeId,
            ordinal,
            recordId: expected.recordId,
            role: expected.role,
          };
          return [exactAgentRecord];
        },
      }}
      onRespondPermission={() => {}}
    />
  </StrictMode>,
);

const singleAgentCard: ChatMessage = {
  id: "single-agent-card-probe",
  role: "agent-group",
  text: "SINGLE_AGENT_CARD",
  ts: 3,
  _completed: true,
  childBlocks: [{ kind: "text", text: "SINGLE_AGENT_PROCESS_MARKER" }],
};

createRoot(document.getElementById("single-agent-card-root")!).render(
  <StrictMode>
    <MessageRenderer
      message={singleAgentCard}
      sig="single-agent-card-probe"
      isLast
      sending={false}
      inActiveTurn
      cb={{}}
      onRespondPermission={() => {}}
    />
  </StrictMode>,
);

const teamAgentCard: ChatMessage = {
  id: "team-agent-card-probe",
  role: "agent-group",
  text: "TEAM_AGENT_GOAL",
  ts: 4,
  _delegate: true,
  _delegateAgentId: "TEAM_AGENT_CARD",
  _completed: true,
  childBlocks: [{ kind: "text", text: "TEAM_AGENT_PROCESS_MARKER" }],
};

createRoot(document.getElementById("team-agent-card-root")!).render(
  <StrictMode>
    <TeamPanel members={[teamAgentCard]} sig="team-agent-card-probe" />
  </StrictMode>,
);

createRoot(document.getElementById("tool-card-polish-root")!).render(<ToolCardPolishProbe />);

createRoot(document.getElementById("interrupted-tool-status-root")!).render(
  <StrictMode>
    <div>
      <div id="interrupted-historical-tool">
        <ToolCard
          message={{
            toolName: "Agent",
            inputJson: { description: "中断的历史子任务" },
            _completed: false,
            _timelineRecord: true,
            _dispatchOutcome: "interrupted",
          }}
        />
      </div>
      <div id="live-incomplete-tool">
        <ToolCard
          message={{ toolName: "Agent", inputJson: { description: "仍在执行的实时子任务" }, _completed: false }}
        />
      </div>
      <div id="completed-interrupted-tool">
        <ToolCard
          message={{
            toolName: "Agent",
            inputJson: { description: "中断前已完成的子任务" },
            _completed: true,
            _timelineRecord: true,
            _dispatchOutcome: "interrupted",
          }}
        />
      </div>
    </div>
  </StrictMode>,
);

const timelineThinking: ChatMessage = {
  id: "timeline-thinking-live",
  role: "thinking",
  text: "EXACT_LIVE_TIMELINE_THINKING",
  ts: 3,
  _source: "server",
  _orderSeq: 3,
  _timelineRecord: true,
  _timelineUnitKey: "outer:3:timeline-thinking-live",
};

function TimelineThinkingProbe() {
  const [sending, setSending] = useState(true);
  useLayoutEffect(() => {
    window.__completeTimelineThinking = () => setSending(false);
    return () => { window.__completeTimelineThinking = () => {}; };
  }, []);
  return (
    <MessageList
      messages={[timelineThinking]}
      sending={sending}
      cb={{}}
      onRespondPermission={() => {}}
    />
  );
}

createRoot(document.getElementById("timeline-thinking-root")!).render(
  <StrictMode>
    <TimelineThinkingProbe />
  </StrictMode>,
);

const initialTail: ChatMessage[] = Array.from({ length: 96 }, (_, index) => ({
  id: `scroll-tail-${index}`,
  role: "user",
  text: `SCROLL_TAIL_${index}`,
  ts: 10 + index,
  _source: "server",
  _orderSeq: 200 + index,
  _timelineRecord: true,
  _timelineUnitKey: `outer:${200 + index}:scroll-tail-${index}`,
}));

function olderPage(cursor: string): ChatMessage[] {
  // The opaque cursor contract is strict prepend: every returned logical
  // ordinal precedes the oldest resident tail record.
  const start = cursor === "cursor-200" ? 134 : 70;
  return Array.from({ length: 64 }, (_, index) => ({
    id: `scroll-old-${cursor}-${index}`,
    role: index % 3 === 0 ? "thinking" : index % 3 === 1 ? "tool" : "assistant",
    text: `SCROLL_OLDER_${cursor}_${index}`,
    ts: start + index,
    _source: "server",
    _orderSeq: start + index,
    _timelineRecord: true,
    _timelineUnitKey: `outer:${start + index}:scroll-old-${cursor}-${index}`,
    _historyPageLoadedFrom: cursor,
    _historyPageKey: `history:${cursor}`,
  } as ChatMessage));
}

function ScrollTimelineProbe() {
  const [scroller, setScroller] = useState<HTMLDivElement | null>(null);
  const [cursor, setCursor] = useState<string | null>("cursor-200");
  const [loading, setLoading] = useState(false);
  const [messages, setMessages] = useState<ChatMessage[]>([
    {
      id: "scroll-user",
      role: "user",
      text: "SCROLL_USER_QUESTION",
      ts: 1,
      status: "replied",
      _source: "server",
      _orderSeq: 198,
      _timelineRecord: true,
      _timelineUnitKey: "outer:198:scroll-user",
    },
    {
      id: "scroll-thinking",
      role: "thinking",
      text: "SCROLL_REAL_THINKING",
      ts: 2,
      _source: "server",
      _orderSeq: 199,
      _timelineRecord: true,
      _timelineUnitKey: "outer:199:scroll-thinking",
    },
    ...initialTail,
    {
      id: "scroll-answer",
      role: "assistant",
      text: "SCROLL_FINAL_ANSWER",
      ts: 500,
      _source: "server",
      _orderSeq: 500,
      _timelineRecord: true,
      _timelineUnitKey: "outer:500:scroll-answer",
    },
  ]);
  const pendingRestoreRef = useRef<{
    anchor: NonNullable<ReturnType<typeof captureVisibleVirtualRowAnchor>>;
    resolve: () => void;
  } | null>(null);
  useLayoutEffect(() => {
    const pending = pendingRestoreRef.current;
    if (!pending || !scroller) return;
    pendingRestoreRef.current = null;
    void restoreVisibleVirtualRowAnchor(scroller, pending.anchor, () => false, undefined, (node, top) => {
      node.scrollTop = top;
    })
      .finally(pending.resolve);
  }, [messages, scroller]);
  const loadOlder = useCallback(async () => {
    if (loading || !cursor) return;
    const requestedCursor = cursor;
    const anchor = scroller ? captureVisibleVirtualRowAnchor(scroller) : null;
    window.__scrollTimeline.anchor = anchor ? {
      key: anchor.key,
      top: anchor.top,
      dataIndex: anchor.dataIndex,
      scrollTop: anchor.scrollTop,
      scrollHeight: anchor.scrollHeight,
    } : null;
    setLoading(true);
    window.__scrollTimeline.calls.push(requestedCursor);
    await new Promise((resolve) => setTimeout(resolve, 40));
    const nextCursor = requestedCursor === "cursor-200" ? "cursor-100" : null;
    const anchored = scroller && anchor
      ? new Promise<void>((resolve) => {
        pendingRestoreRef.current = { anchor, resolve };
      })
      : Promise.resolve();
    setMessages((current) => {
      const merged = mergeTimelineHistoryPage(current, olderPage(requestedCursor));
      if (merged !== current) window.__scrollTimeline.mergedPages += 1;
      return merged;
    });
    setCursor(nextCursor);
    await anchored;
    setLoading(false);
  }, [cursor, loading, scroller]);
  window.__scrollTimeline.messageCount = messages.length;
  window.__scrollTimeline.loading = loading;
  return (
    <div
      ref={setScroller}
      className="chat-scroll-area timeline-scroll-probe"
      data-testid="timeline-scroll-probe"
      tabIndex={0}
    >
      <MessageList
        messages={messages}
        sending={false}
        archive={{
          hasMore: cursor !== null,
          loading,
          error: false,
          onLoadOlder: loadOlder,
        }}
        cb={{}}
        onRespondPermission={() => {}}
        scrollParent={scroller}
        historyGeneration={7}
      />
    </div>
  );
}

createRoot(document.getElementById("timeline-scroll-root")!).render(
  <StrictMode><ScrollTimelineProbe /></StrictMode>,
);

const archiveTail: ChatMessage[] = Array.from({ length: 120 }, (_, index) => ({
  id: `archive-tail-${index}`,
  role: "user",
  text: `ARCHIVE_TAIL_${index}`,
  ts: 300 + index,
  _seq: 300 + index,
  _source: "server",
  _timelineRecord: true,
  _timelineUnitKey: `outer:${300 + index}:archive-tail-${index}`,
}));
const archiveOlder: ChatMessage[] = Array.from({ length: 80 }, (_, index) => ({
  id: `archive-older-${index}`,
  role: "user",
  text: `ARCHIVE_OLDER_${index}`,
  ts: 121 + index,
  _seq: 121 + index,
  _source: "server",
  _timelineRecord: true,
  _timelineUnitKey: `outer:${121 + index}:archive-older-${index}`,
  _historyPageLoadedFrom: "archive-cursor",
  _historyPageKey: "history:archive-cursor",
}));

function ArchiveTimelineProbe() {
  const [scroller, setScroller] = useState<HTMLDivElement | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>(archiveTail);
  const pendingRestoreRef = useRef<{
    anchor: NonNullable<ReturnType<typeof captureVisibleVirtualRowAnchor>>;
    resolve: () => void;
  } | null>(null);
  useLayoutEffect(() => {
    const pending = pendingRestoreRef.current;
    if (!pending || !scroller) return;
    pendingRestoreRef.current = null;
    void restoreVisibleVirtualRowAnchor(scroller, pending.anchor, () => false, undefined, (node, top) => {
      node.scrollTop = top;
    })
      .finally(pending.resolve);
  }, [messages, scroller]);
  const loadOlder = useCallback(async () => {
    const anchor = scroller ? captureVisibleVirtualRowAnchor(scroller) : null;
    window.__archiveTimeline.anchor = anchor ? { key: anchor.key, top: anchor.top } : null;
    window.__archiveTimeline.calls += 1;
    await new Promise((resolve) => setTimeout(resolve, 40));
    const anchored = scroller && anchor
      ? new Promise<void>((resolve) => {
        pendingRestoreRef.current = { anchor, resolve };
      })
      : Promise.resolve();
    setMessages((current) => {
      if (current[0]?.id === archiveOlder[0]?.id) return current;
      window.__archiveTimeline.mergedPages += 1;
      return mergeTimelineHistoryPage(current, archiveOlder);
    });
    await anchored;
  }, [scroller]);
  window.__archiveTimeline.messageCount = messages.length;
  return (
    <div
      ref={setScroller}
      className="chat-scroll-area timeline-scroll-probe"
      data-testid="archive-timeline-scroll-probe"
      tabIndex={0}
    >
      <MessageList
        messages={messages}
        sending={false}
        archive={{
          hasMore: messages.length < 200,
          loading: false,
          error: false,
          onLoadOlder: loadOlder,
        }}
        cb={{}}
        onRespondPermission={() => {}}
        scrollParent={scroller}
        historyGeneration="archive-one-page"
      />
    </div>
  );
}

createRoot(document.getElementById("timeline-archive-root")!).render(
  <StrictMode><ArchiveTimelineProbe /></StrictMode>,
);

type TimelineAnchorSnapshot = {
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

function bindTimelineAnchorApi(
  target: Window["__paintAnchor"] | Window["__estimateAnchor"],
  scroller: HTMLDivElement | null,
  stick: ReturnType<typeof createStickToBottomController>,
  onArmSticky?: () => void,
) {
  const snapshot = (): TimelineAnchorSnapshot => {
    if (!scroller) {
      return {
        following: stick.following.current,
        key: null,
        top: null,
        scrollTop: 0,
        scrollHeight: 0,
        clientHeight: 0,
        paintCount: 0,
        windowCount: 0,
        spacerTop: 0,
      };
    }
    const anchor = captureVisibleVirtualRowAnchor(scroller);
    const rows = Array.from(scroller.querySelectorAll<HTMLElement>("[data-chat-virtual-key]"));
    const fallback = rows.at(-1);
    const fallbackKey = fallback?.getAttribute("data-chat-virtual-key") ?? null;
    const fallbackTop = fallback
      ? fallback.getBoundingClientRect().top - scroller.getBoundingClientRect().top
      : null;
    const list = scroller.querySelector("[data-testid='timeline-short-list']");
    const spacer = scroller.querySelector("[data-testid='timeline-paint-spacer-top']");
    return {
      following: stick.following.current,
      key: anchor?.key ?? fallbackKey,
      top: anchor?.top ?? fallbackTop,
      scrollTop: scroller.scrollTop,
      scrollHeight: scroller.scrollHeight,
      clientHeight: scroller.clientHeight,
      paintCount: Number(list?.getAttribute("data-timeline-paint-count") ?? 0),
      windowCount: Number(list?.getAttribute("data-timeline-window-count") ?? 0),
      spacerTop: spacer instanceof HTMLElement ? spacer.getBoundingClientRect().height : 0,
    };
  };
  target.following = stick.following.current;
  target.armSticky = () => {
    if (!scroller) return;
    stick.reset();
    stick.scrollToBottom(scroller);
    stick.onScroll(scroller);
    target.following = stick.following.current;
    onArmSticky?.();
  };
  target.mark = () => stick.markUserIntent();
  target.userScrollBy = (delta: number) => {
    if (!scroller) return;
    stick.markUserIntent();
    scroller.scrollTop = Math.max(0, scroller.scrollTop + delta);
    // 真实用户滚动时主线程看到的 scrollTop 与 scroll 事件在同一渲染步同步更新;程序化写
    // scrollTop 则要等下一帧才派发 scroll 事件。若上一步画窗 setPaintRange 的 React commit
    // 恰好落在这个窗口(高负载下常见),MessageRenderer 的 span 校正会拿 scroll 事件里捕获的
    // 旧锚点把本步滚动整段回拨(T53 间歇 500px「跳动」)。同步派发一次 scroll 事件,让
    // 监听器立刻在新位置重捕锚点,与真实滚动的可观测顺序一致;随后浏览器原生事件在同位置
    // 重复捕获一次,无副作用。
    scroller.dispatchEvent(new Event("scroll"));
    stick.onScroll(scroller);
    target.following = stick.following.current;
  };
  target.snapshot = snapshot;
  target.rowTop = (key: string) => {
    if (!scroller) return null;
    const row = scroller.querySelector(`[data-chat-virtual-key="${key}"]`);
    if (!(row instanceof HTMLElement)) return null;
    return row.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
  };
  if (typeof target.appendUserRow !== "function") {
    target.appendUserRow = () => "";
  }
  target.growAboveViewport = (deltaPx: number) => {
    if (!scroller) return false;
    const viewport = scroller.getBoundingClientRect();
    const rows = Array.from(scroller.querySelectorAll<HTMLElement>("[data-chat-virtual-key]"));
    const above = rows.find((row) => row.getBoundingClientRect().bottom < viewport.top - 8);
    if (!above) return false;
    const anchor = captureVisibleVirtualRowAnchor(scroller);
    const current = above.getBoundingClientRect().height;
    above.style.minHeight = `${Math.max(current, 0) + deltaPx}px`;
    if (anchor) {
      correctToVisibleVirtualRowAnchor(scroller, anchor, (node, top) => stick.correctTo(node, top));
    }
    return true;
  };
}

function PaintWindowAnchorProbe() {
  const [scroller, setScroller] = useState<HTMLDivElement | null>(null);
  const [, bumpPaint] = useState(0);
  const stick = useRef(createStickToBottomController()).current;
  const followBottomRef = useMemo(() => ({
    get current() {
      return stick.following.current;
    },
    set current(value: boolean) {
      stick.following.current = value;
    },
    scrollToBottom: stick.scrollToBottom,
    correctTo: stick.correctTo,
  }), [stick]);
  const [messages, setMessages] = useState<ChatMessage[]>(() => Array.from({ length: 180 }, (_, index) => ({
    id: `paint-row-${index}`,
    role: "user" as const,
    text: index % 2 === 0 ? "PAINT_SHORT" : "PAINT_TALL",
    ts: index,
    status: "sent" as const,
    _source: "server" as const,
    _timelineRecord: true,
    _timelineUnitKey: `outer:${index}:paint-${index % 2 === 0 ? "short" : "tall"}-${index}`,
  })));
  // T60:离底(unfollow)后模拟用户新发送 —— 与 App 乐观追加同形(local、sending)。修复前
  // selectPaintRange 的 hysteresis 保住旧 end,这条行只落到底部 spacer 里,滚动前不渲染。
  window.__paintAnchor.appendUserRow = (text: string) => {
    const index = messages.length;
    const key = `outer:${index}:paint-append-${index}`;
    setMessages((prev) => [
      ...prev,
      {
        id: `paint-append-${index}`,
        role: "user" as const,
        text,
        ts: index,
        status: "sending" as const,
        _source: "local" as const,
        _timelineRecord: true,
        _timelineUnitKey: key,
      },
    ]);
    return key;
  };
  bindTimelineAnchorApi(window.__paintAnchor, scroller, stick, () => {
    bumpPaint((value) => value + 1);
  });
  return (
    <div
      ref={setScroller}
      className="chat-scroll-area timeline-scroll-probe"
      data-testid="paint-anchor-scroll-probe"
      tabIndex={0}
      onScroll={(event) => {
        stick.onScroll(event.currentTarget);
        window.__paintAnchor.following = stick.following.current;
      }}
      onWheel={() => stick.markUserIntent()}
      onTouchStart={() => stick.markUserIntent()}
      onPointerDown={() => stick.markUserIntent()}
    >
      <MessageList
        messages={messages}
        sending={false}
        cb={{}}
        onRespondPermission={() => {}}
        scrollParent={scroller}
        historyGeneration="paint-anchor"
        followBottomRef={followBottomRef}
      />
    </div>
  );
}

function EstimateAnchorProbe() {
  const [scroller, setScroller] = useState<HTMLDivElement | null>(null);
  const stick = useRef(createStickToBottomController()).current;
  const followBottomRef = useMemo(() => ({
    get current() {
      return stick.following.current;
    },
    set current(value: boolean) {
      stick.following.current = value;
    },
    scrollToBottom: stick.scrollToBottom,
    correctTo: stick.correctTo,
  }), [stick]);
  const messages = useMemo<ChatMessage[]>(() => Array.from({ length: 40 }, (_, index) => ({
    id: `estimate-row-${index}`,
    role: "user" as const,
    text: "ESTIMATE_ROW",
    ts: index,
    status: "sent" as const,
    _source: "server" as const,
    _timelineRecord: true,
    _timelineUnitKey: `outer:${index}:estimate-${index}`,
  })), []);
  bindTimelineAnchorApi(window.__estimateAnchor, scroller, stick);
  return (
    <div
      ref={setScroller}
      className="chat-scroll-area timeline-scroll-probe"
      data-testid="estimate-anchor-scroll-probe"
      tabIndex={0}
      onScroll={(event) => {
        stick.onScroll(event.currentTarget);
        window.__estimateAnchor.following = stick.following.current;
      }}
      onWheel={() => stick.markUserIntent()}
      onTouchStart={() => stick.markUserIntent()}
      onPointerDown={() => stick.markUserIntent()}
    >
      <MessageList
        messages={messages}
        sending={false}
        cb={{}}
        onRespondPermission={() => {}}
        scrollParent={scroller}
        historyGeneration="estimate-anchor"
        followBottomRef={followBottomRef}
      />
    </div>
  );
}

let paintProbesMounted = false;
window.__mountPaintProbes = () => {
  if (paintProbesMounted) return;
  paintProbesMounted = true;
  createRoot(document.getElementById("timeline-paint-anchor-root")!).render(
    <StrictMode><PaintWindowAnchorProbe /></StrictMode>,
  );
  createRoot(document.getElementById("timeline-estimate-anchor-root")!).render(
    <StrictMode><EstimateAnchorProbe /></StrictMode>,
  );
};

// ── T61 刷新后 HUD 钉住 + 畸形 agent-group 只落 MessageBoundary ─────────────────
//
// 复用 OCV5-70 真实会话精简 fixture(与 ocv5-70TimelineRender.test.tsx 同一权威):
// 含 hydration 形态 TodoWrite(inputJson.todos,一条 pending)与畸形 agent-group
// (steps 非数组 / 含 null)。刷新后 wsSending=false,App 以 active={false} 挂 HUD;
// 修复前 PinnedTaskTracker 依赖 active 一刀切隐藏,HUD 消失;畸形行修复前打穿整棵
// SessionTimelineBoundary 报「会话内容渲染失败」。
const HUD_PROBE_MESSAGES = ocv570TimelineFixture as unknown as ChatMessage[];
function HudRefreshProbe() {
  const todos = extractLatestTodos(HUD_PROBE_MESSAGES);
  return (
    <div data-testid="hud-refresh-probe">
      <div data-testid="hud-refresh-tracker">
        <PinnedTaskTracker todos={todos} active={false} />
      </div>
      <SessionTimelineBoundary resetKey="browser-hud-refresh">
        <MessageList
          messages={HUD_PROBE_MESSAGES}
          sending={false}
          cb={{}}
          onRespondPermission={() => {}}
        />
      </SessionTimelineBoundary>
    </div>
  );
}
let hudProbeMounted = false;
window.__mountHudProbe = () => {
  if (hudProbeMounted) return;
  hudProbeMounted = true;
  createRoot(document.getElementById("hud-refresh-root")!).render(
    <StrictMode><HudRefreshProbe /></StrictMode>,
  );
};

// ── T67 过程卡越过所属 user：merge/restore 自愈 + 真 MessageList 红绿对照 ──
const CARD_OWNER_USER: ChatMessage = {
  id: "u",
  role: "user",
  text: "BROWSER_CARD_OWNER_USER",
  ts: 100,
  _orderSeq: 1,
  _source: "server",
};
const CARD_OWNER_ASSISTANT: ChatMessage = {
  id: "a",
  role: "assistant",
  text: "BROWSER_CARD_OWNER_ASSISTANT",
  ts: 400,
  _orderSeq: 2,
  _source: "server",
  _clientMessageId: "u",
};
const CARD_OWNER_GROUP: ChatMessage = {
  id: "g",
  role: "agent-group",
  text: "BROWSER_CARD_OWNER_GROUP",
  ts: 200,
  _turnOwnerId: "u",
};
const CARD_OWNER_QUESTION: ChatMessage = {
  id: "q",
  role: "permission",
  text: "BROWSER_CARD_OWNER_QUESTION",
  ts: 300,
  _turnOwnerId: "u",
  _resolved: false,
  requestId: "browser-card-owner-q",
};

function ProcessCardOwnerProbe({ messages }: { messages: ChatMessage[] }) {
  return (
    <div data-testid="process-card-owner-probe" className="timeline-scroll-probe">
      <SessionTimelineBoundary resetKey="browser-process-card-owner">
        <MessageList
          messages={messages}
          sending={false}
          cb={{}}
          onRespondPermission={() => {}}
        />
      </SessionTimelineBoundary>
    </div>
  );
}

let processCardOwnerMounted = false;
window.__mountProcessCardOwnerProbe = () => {
  if (processCardOwnerMounted) return;
  processCardOwnerMounted = true;
  const poisoned = [CARD_OWNER_GROUP, CARD_OWNER_QUESTION, CARD_OWNER_USER, CARD_OWNER_ASSISTANT];
  const sorted = stableSortByTs(poisoned.map((message) => ({ ...message })));
  const repaired = repairPostFinalProcessOrder(sorted.map((message) => ({ ...message })));
  const merged = mergeFullServerWins(
    [CARD_OWNER_USER, CARD_OWNER_ASSISTANT],
    poisoned,
  );
  const incremental = applyServerIncremental(poisoned, []);
  const makeColdSocket = () => new ChatSocket({
    getToken: () => "browser-card-owner",
    getAuthEpoch: () => 0,
    silentRefresh: async (epoch) => ({ kind: "transient" as const, epoch, retryAfterMs: 500 }),
    onAuthExpired: () => {},
    defaultAgentId: "main",
  });
  const timeline = [CARD_OWNER_USER, CARD_OWNER_ASSISTANT]
    .map((message) => ({ ...message, _timelineRecord: true }));
  const original = makeColdSocket();
  original.applyServerMessages("browser-card-owner", "main", timeline, true, 2, {
    timelineGeneration: 1, serverUpdatedAt: 1,
  });
  original.sessions.get("browser-card-owner")!.messages = [
    timeline[0], { ...CARD_OWNER_GROUP }, timeline[1], { ...CARD_OWNER_QUESTION },
  ];
  const stored = original.toStored("browser-card-owner")!;
  const reloaded = makeColdSocket();
  reloaded.loadStored(stored);
  reloaded.applyServerMessages("browser-card-owner", "main", timeline, true, 2, {
    timelineGeneration: 1, serverUpdatedAt: 2,
  });
  const cacheRestored = reloaded.sessions.get("browser-card-owner")!.messages;
  const recoverId = "m-recover-3hev56n0kpyl1";
  const firstUser: ChatMessage = {
    id: "u-first",
    role: "user",
    text: "BROWSER_CARD_OWNER_FIRST_USER",
    ts: 10,
    _orderSeq: 1,
    _source: "server",
  };
  const recoverUser: ChatMessage = {
    id: recoverId,
    role: "user",
    text: "BROWSER_CARD_OWNER_RECOVER_USER",
    ts: 50,
    _orderSeq: 3,
    _source: "server",
  };
  const recoverAssistant: ChatMessage = {
    id: "a-recover",
    role: "assistant",
    text: "BROWSER_CARD_OWNER_RECOVER_ASSISTANT",
    ts: 80,
    _orderSeq: 4,
    _source: "server",
    _clientMessageId: recoverId,
  };
  const recoverGroup: ChatMessage = {
    id: "g-recover",
    role: "agent-group",
    text: "BROWSER_CARD_OWNER_RECOVER_GROUP",
    ts: 20,
    _turnOwnerId: recoverId,
  };
  const recovered = repairPostFinalProcessOrder([
    recoverGroup,
    firstUser,
    recoverUser,
    recoverAssistant,
  ]);
  const missingOwner = repairPostFinalProcessOrder([
    { id: "g-archived", role: "agent-group", text: "kept", ts: 1, _turnOwnerId: "u-not-loaded" },
    { id: "u2", role: "user", text: "later", ts: 2, _orderSeq: 9, _source: "server" },
    {
      id: "a2",
      role: "assistant",
      text: "later-answer",
      ts: 3,
      _orderSeq: 10,
      _source: "server",
      _clientMessageId: "u2",
    },
  ]);
  const serverTape: ChatMessage[] = [
    { id: "g-server", role: "agent-group", text: "srv", ts: 1, _source: "server", _turnOwnerId: "u1" },
    { id: "u1", role: "user", text: "user", ts: 2, _orderSeq: 1, _source: "server" },
    {
      id: "think1",
      role: "thinking",
      text: "think",
      ts: 3,
      _source: "server",
      _clientMessageId: "u1",
      _orderSeq: 2,
    },
    {
      id: "a1",
      role: "assistant",
      text: "done",
      ts: 4,
      _source: "server",
      _clientMessageId: "u1",
      _orderSeq: 2,
      _turnTapeOrdinal: 2,
    },
  ];
  const nextUserBound = repairPostFinalProcessOrder([
    { id: "u1", role: "user", text: "one", ts: 1 },
    { id: "a1", role: "assistant", text: "first", ts: 2, _clientMessageId: "u1" },
    { id: "u2", role: "user", text: "two", ts: 3 },
    { id: "g1", role: "agent-group", text: "late", ts: 4, _turnOwnerId: "u1" },
  ]);
  const clean = [
    CARD_OWNER_USER,
    CARD_OWNER_GROUP,
    CARD_OWNER_ASSISTANT,
  ];
  window.__processCardOwner = {
    sortIds: sorted.map((message) => message.id),
    repairedIds: repaired.map((message) => message.id),
    mergeIds: merged.map((message) => message.id),
    incrementalIds: incremental.map((message) => message.id),
    cachedIds: stored.messages.map((message) => message.id),
    cacheReloadIds: cacheRestored.map((message) => message.id),
    recoverIds: recovered.map((message) => message.id),
    missingOwnerIds: missingOwner.map((message) => message.id),
    serverTapeIds: repairPostFinalProcessOrder(serverTape).map((message) => message.id),
    nextUserBoundIds: nextUserBound.map((message) => message.id),
    cleanUnchanged: repairPostFinalProcessOrder(clean) === clean,
    idempotent: repairPostFinalProcessOrder(repaired) === repaired
      && applyServerIncremental(incremental, []) === incremental,
  };
  const root = document.getElementById("process-card-owner-root")!;
  root.innerHTML = "";
  const poisonMount = document.createElement("div");
  poisonMount.id = "process-card-owner-poison";
  const repairMount = document.createElement("div");
  repairMount.id = "process-card-owner-repaired";
  root.append(poisonMount, repairMount);
  createRoot(poisonMount).render(
    <StrictMode><ProcessCardOwnerProbe messages={poisoned} /></StrictMode>,
  );
  createRoot(repairMount).render(
    <StrictMode><ProcessCardOwnerProbe messages={cacheRestored} /></StrictMode>,
  );
};

// ── T21 真 WS 帧 → 真 ChatSocket → 真 MessageList ────────────────────────────
//
// 补的是"帧 → reducer → 虚拟列表 → 卡片"这条链的中段:jsdom 单测只喂 reducer 已经
// 消化过的 ChatMessage 行,其他 browser 用例直接把手写 stub 行挂 MessageRenderer;
// 真实 wire 帧被 ChatSocket 消化后到底渲成什么,过去两侧都没有人守(#147→#158 十一连修
// 全落在这段上)。
//
// stub 只替换**传输**(WebSocket),ChatSocket / reducer / MessageList / 各卡片全部是
// 生产实现;帧来自单一权威 fixture,且由 replayFrames.contract.test.ts 对 protocol
// typebox schema 逐帧校验,不是"看起来像"的手写 JSON。
type HarnessSocketEvent = { data: string };

class HarnessWebSocket {
  static latest: HarnessWebSocket | null = null;
  readyState = 0;
  bufferedAmount = 0;
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: HarnessSocketEvent) => void) | null = null;
  onclose: ((ev: { code: number; reason: string }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;

  constructor(_url: string, _protocols?: string[]) {
    HarnessWebSocket.latest = this;
    // 真握手是异步的;同步 open 会把"连接前入队、就绪后排空"这条真实路径抹掉。
    setTimeout(() => {
      this.readyState = 1;
      this.onopen?.({});
    }, 0);
  }

  send(data: string): void {
    window.__replay.sent.push(data);
    // keepalive ping 必须有 pong,否则 10s 后 socket 自判死链主动重连,给用例引入噪声。
    let parsed: { type?: string; id?: number } | null = null;
    try {
      parsed = JSON.parse(data) as { type?: string; id?: number };
    } catch {
      parsed = null;
    }
    if (parsed?.type === "ping") {
      setTimeout(() => this.deliver({ type: "pong", id: parsed?.id }), 0);
    }
  }

  close(code = 1000, reason = ""): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }

  /** 把一帧 server → client 的 wire 帧交给真实 onmessage handler。 */
  deliver(frame: unknown): void {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
}

let replayReportedErrors = 0;
let replaySyncCalls = 0;
/** HTTP face of the session snapshot for the replay socket (snapshot paging). */
let replaySnapshotRead: () => Promise<unknown> = async () => null;
const replaySocket = new ChatSocket({
  getToken: () => "harness-replay-token",
  getAuthEpoch: () => 0,
  silentRefresh: async (epoch) => ({ kind: "transient", epoch, retryAfterMs: 1000 }),
  onAuthExpired: () => {},
  defaultAgentId: REPLAY_AGENT_ID,
  reportClientError: () => { replayReportedErrors += 1; },
  syncSession: () => { replaySyncCalls += 1; },
  readSessionSnapshot: () => replaySnapshotRead() as ReturnType<NonNullable<ChatSocketDeps["readSessionSnapshot"]>>,
});
replaySocket.ensureSession(REPLAY_SESSION_ID, REPLAY_AGENT_ID, "replay 会话");

/** ageTurnClock mutates session timestamps in place; this re-renders the probe. */
const REPLAY_RERENDER_EVENT = "replay-rerender";

function ReplayTimelineProbe() {
  const [scroller, setScroller] = useState<HTMLDivElement | null>(null);
  const [, setRerender] = useState(0);
  useEffect(() => {
    const onRerender = () => setRerender((n) => n + 1);
    window.addEventListener(REPLAY_RERENDER_EVENT, onRerender);
    return () => window.removeEventListener(REPLAY_RERENDER_EVENT, onRerender);
  }, []);
  const snap = useSyncExternalStore(replaySocket.subscribe, replaySocket.getSnapshot);
  void snap.version;
  const session = snap.sessions.get(REPLAY_SESSION_ID);
  const messages = session?.messages ?? [];
  const sending = replaySocket.isSessionBusy(REPLAY_SESSION_ID);
  window.__replay.sending = sending;
  window.__replay.rows = messages.map((m) => ({ role: m.role, id: m.id }));
  return (
    <div
      ref={setScroller}
      className="chat-scroll-area timeline-scroll-probe"
      data-testid="replay-timeline-probe"
      tabIndex={0}
    >
      <MessageList
        messages={messages}
        sending={sending}
        turnActivity={sending ? {
          startedAt: session?._turnStartedAt ?? null,
          lastFrameAt: session?._lastFrameAt,
          transport: snap.status.cls,
          detached: session ? isTurnDetached(session) : false,
          // 与 App.tsx turnActivity 同源:working detail(含模型思考态)走 progressHint。
          progressHint: session?._turnProgressHint,
          turnStatus: session?._turnStatus ?? null,
          agentName: "助手",
        } : null}
        cb={{}}
        onRespondPermission={() => {}}
        scrollParent={scroller}
        historyGeneration={`replay::${REPLAY_SESSION_ID}`}
      />
    </div>
  );
}

createRoot(document.getElementById("timeline-replay-root")!).render(
  <StrictMode><ReplayTimelineProbe /></StrictMode>,
);

const chatEntryUxAuth = createMemoryAuthSession(() => {}, "browser-chat-entry-ux-token");
const chatEntryUxUser: User = {
  id: "browser-chat-entry-user",
  displayName: "Browser User",
  roles: ["user"],
};

function ChatEntryUxProbe() {
  const socketRef = useRef<UseChatSocket | null>(null);
  const { sessions, activeId, newSession, onHydrated } = useSessionList({
    demo: false,
    auth: null,
    authSession: chatEntryUxAuth,
    user: chatEntryUxUser,
    agentId: "main",
    sockRef: socketRef,
    confirmDialog: async () => true,
    promptText: async () => null,
    clearChatError: () => {},
    onNewSessionReset: () => {},
    onActiveSessionDeleted: () => {},
  });
  useLayoutEffect(() => {
    onHydrated([{
      id: "browser-existing-session",
      agentId: "main",
      title: "已有会话",
      messages: [],
      createdAt: 1,
      lastAt: 1,
    }]);
  }, [onHydrated]);

  return (
    <div>
      <section data-testid="new-session-probe">
        <button type="button" onClick={newSession}>新建会话测试</button>
        <span data-testid="new-session-active-state">{activeId ?? "blank"}</span>
        <div data-testid="new-session-count">{sessions.length}</div>
        {sessions.map((session) => (
          <div key={session.id} data-testid="new-session-row">{session.title}</div>
        ))}
      </section>
      <section data-testid="partial-history-probe">
        <MessageList
          messages={[{
            id: "partial-history-visible",
            role: "user",
            text: "PARTIAL_HISTORY_VISIBLE_MESSAGE",
            ts: 1,
            status: "sent",
          }]}
          sending={false}
          historyLoading
          cb={{}}
          onRespondPermission={() => {}}
        />
      </section>
    </div>
  );
}

createRoot(document.getElementById("chat-entry-ux-root")!).render(
  <StrictMode><ChatEntryUxProbe /></StrictMode>,
);

{
  let pushed = 0;
  let frames: ReturnType<typeof replayTurnFrames> = [];
  let activeClientMessageId: string | undefined;
  const live = (): HarnessWebSocket => {
    const ws = HarnessWebSocket.latest;
    if (!ws || ws.readyState !== 1) throw new Error("replay 传输未就绪");
    return ws;
  };
  window.__replayDrive = {
    openTurn: async () => {
      const original = window.WebSocket;
      (window as unknown as { WebSocket: unknown }).WebSocket = HarnessWebSocket;
      try {
        replaySocket.setGateReady(true);
        replaySocket.start();
        // 等真实握手完成(onopen → hello 已发)。
        for (let i = 0; i < 100 && HarnessWebSocket.latest?.readyState !== 1; i++) {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      } finally {
        (window as unknown as { WebSocket: unknown }).WebSocket = original;
      }
      const ws = live();
      // relay 就绪是投递前置:没有它,消息只会停在离线队列里。
      ws.deliver(relayReadyFrame);
      const sentBefore = window.__replay.sent.length;
      replaySocket.sendMessage({
        sessId: REPLAY_SESSION_ID,
        agentId: REPLAY_AGENT_ID,
        text: REPLAY_MARKERS.userText,
        model: "glm-5.2",
      });
      // 从**真实发出的帧**里取 clientMessageId,而不是回读内部状态:证明发送侧也走通了。
      let cmid: string | undefined;
      for (let i = 0; i < 100 && !cmid; i++) {
        for (const raw of window.__replay.sent.slice(sentBefore)) {
          try {
            const frame = JSON.parse(raw) as { type?: string; clientMessageId?: string };
            if (frame.type === "inbound.message" && frame.clientMessageId) {
              cmid = frame.clientMessageId;
            }
          } catch {
            /* 非 JSON 帧忽略 */
          }
        }
        if (!cmid) await new Promise((resolve) => setTimeout(resolve, 10));
      }
      if (!cmid) throw new Error("真实发送未产生 inbound.message 帧");
      ws.deliver(admittedAckFrame(cmid));
      frames = replayTurnFrames(cmid);
      activeClientMessageId = cmid;
      pushed = 0;
      return cmid;
    },
    pushNextFrame: () => {
      if (pushed >= frames.length) throw new Error("replay 帧已推完");
      live().deliver(frames[pushed]);
      pushed += 1;
      return pushed;
    },
    pushRemainingFrames: () => {
      const ws = live();
      while (pushed < frames.length) {
        ws.deliver(frames[pushed]);
        pushed += 1;
      }
      return pushed;
    },
    frameCount: () => frames.length,
    pushRetryStatus: () => {
      const session = replaySocket.sessions.get(REPLAY_SESSION_ID);
      if (!session || !session._sendingInFlight) {
        throw new Error("retry status 注入前没有真实在途 turn");
      }
      // 真 wire → HarnessWebSocket → ChatSocket.dispatch → reducer → MessageList footer。
      live().deliver(legacyRetryStatusFrame(Date.now() + 1_000));
    },
    pushWaitingForUserStatus: () => {
      const session = replaySocket.sessions.get(REPLAY_SESSION_ID);
      if (!session || !session._sendingInFlight) {
        throw new Error("waiting_for_user 注入前没有真实在途 turn");
      }
      live().deliver({
        type: "outbound.turn_status",
        sessionKey: `agent:${REPLAY_AGENT_ID}:webchat:dm:${REPLAY_SESSION_ID}`,
        channel: "webchat",
        peer: { id: REPLAY_SESSION_ID, kind: "dm" },
        status: "waiting_for_user",
      });
    },
    pushEngineStartupStatus: (status) => {
      const session = replaySocket.sessions.get(REPLAY_SESSION_ID);
      if (!session || !session._sendingInFlight) {
        throw new Error("engine 启动态注入前没有真实在途 turn");
      }
      live().deliver({
        type: "outbound.turn_status",
        sessionKey: `agent:${REPLAY_AGENT_ID}:webchat:dm:${REPLAY_SESSION_ID}`,
        channel: "webchat",
        peer: { id: REPLAY_SESSION_ID, kind: "dm" },
        status,
      });
    },
    ageTurnClock: (ms) => {
      const session = replaySocket.sessions.get(REPLAY_SESSION_ID);
      if (!session || !session._sendingInFlight) {
        throw new Error("回合计时回拨前没有真实在途 turn");
      }
      if (session._turnStartedAt != null) session._turnStartedAt -= ms;
      if (session._lastFrameAt !== undefined) session._lastFrameAt -= ms;
      replaySocket.scheduleNotify({ immediate: true });
      window.dispatchEvent(new Event(REPLAY_RERENDER_EVENT));
    },
    pushDetachedSnapshot: (status) => {
      const session = replaySocket.sessions.get(REPLAY_SESSION_ID);
      if (!session || !session._sendingInFlight) {
        throw new Error("hello 快照注入前没有真实在途 turn");
      }
      live().deliver({
        type: "outbound.turn_status",
        sessionKey: `agent:${REPLAY_AGENT_ID}:webchat:dm:${REPLAY_SESSION_ID}`,
        channel: "webchat",
        peer: { id: REPLAY_SESSION_ID, kind: "dm" },
        status,
        meta: { detached: true, since: session._turnStartedAt ?? Date.now() },
      });
    },
    pushModelThinking: (active) => {
      const session = replaySocket.sessions.get(REPLAY_SESSION_ID);
      if (!session || !session._sendingInFlight) {
        throw new Error("模型思考态注入前没有真实在途 turn");
      }
      const routing = {
        type: "outbound.turn_status" as const,
        sessionKey: `agent:${REPLAY_AGENT_ID}:webchat:dm:${REPLAY_SESSION_ID}`,
        channel: "webchat",
        peer: { id: REPLAY_SESSION_ID, kind: "dm" as const },
      };
      // 只发思考 keepalive,不先发 null:gateway 的 null 清态帧可能在断线/ring 淘汰中丢失,
      // 前端必须单凭 working(thinking) 结束启动态(gateway 发帧顺序由单测锁)。
      if (active) {
        live().deliver({ ...routing, status: "working", detail: "thinking" });
      } else {
        live().deliver({ ...routing, status: null });
      }
    },
    pushRetrySuccess: () => {
      if (!activeClientMessageId) throw new Error("retry success 注入前缺 clientMessageId");
      const sessionKey = `agent:${REPLAY_AGENT_ID}:webchat:dm:${REPLAY_SESSION_ID}`;
      const session = replaySocket.sessions.get(REPLAY_SESSION_ID);
      if (!session) throw new Error("retry success 注入前缺 replay session");
      // frameSeq 是 per-sessionKey 的跨 turn 单调游标，不会在新 user turn 归零。
      // T29 与 T46 连续复用同一真实 ChatSocket；若每轮都伪造 7/8，第二轮 final
      // 会被生产 reducer 正确视作重复帧丢弃，反而把 harness 自己留在 sending。
      const frameSeq = Math.max(
        session._lastFrameSeqByKey?.[sessionKey] ?? 0,
        session._lastFrameSeq ?? 0,
      ) + 1;
      const base = {
        type: "outbound.message",
        sessionKey,
        channel: "webchat",
        peer: { id: REPLAY_SESSION_ID, kind: "dm" },
        clientMessageId: activeClientMessageId,
      };
      live().deliver({
        ...base,
        frameSeq,
        blocks: [{
          kind: "text",
          text: REPLAY_MARKERS.retrySuccess,
          messageId: "srv-browser-retry-success",
        }],
        isFinal: false,
      });
      live().deliver({ ...base, frameSeq: frameSeq + 1, blocks: [], isFinal: true });
    },
    runDurableOverlap: async () => {
      replaySocket.removeSession(REPLAY_SESSION_ID);
      const session = replaySocket.ensureSession(REPLAY_SESSION_ID, REPLAY_AGENT_ID, "durable overlap");
      const clientMessageId = "m-browser-durable-overlap";
      const sessionKey = `agent:${REPLAY_AGENT_ID}:webchat:dm:${REPLAY_SESSION_ID}`;
      const markers = {
        thinking: "BROWSER_DURABLE_THOUGHT_ONCE",
        toolCommand: "printf BROWSER_DURABLE_TOOL_ONCE",
        toolOutput: "BROWSER_DURABLE_OUTPUT_ONCE",
        answer: "BROWSER_DURABLE_ANSWER_ONCE",
      };
      session.messages.push({
        id: clientMessageId,
        role: "user",
        text: "BROWSER_DURABLE_USER",
        ts: 1,
        status: "sent",
      });
      session._lastFrameSeqByKey = { [sessionKey]: 99 };
      session._lastFrameSeq = 99;
      const payload = (frameSeq: number, blocks: unknown[]) => ({
        type: "outbound.message",
        sessionKey,
        frameSeq,
        channel: "webchat",
        peer: { id: REPLAY_SESSION_ID, kind: "dm" },
        clientMessageId,
        blocks,
        isFinal: false,
        ts: frameSeq + 10,
      });
      const record = (recordId: string, frameSeq: number, blocks: unknown[]) => ({
        recordId,
        streamKey: "dispatch:33333333-3333-4333-8333-333333333333:1",
        source: "gateway" as const,
        clientMessageId,
        payload: payload(frameSeq, blocks),
      });
      const overlapBlocks = [
        { kind: "thinking", text: markers.thinking },
        {
          kind: "tool_use",
          blockId: "browser-durable-call",
          toolName: "exec_command",
          inputJson: { cmd: markers.toolCommand },
          partial: false,
        },
        {
          kind: "tool_result",
          blockId: "browser-durable-result",
          toolUseBlockId: "browser-durable-call",
          toolName: "exec_command",
          isError: false,
          output: markers.toolOutput,
        },
        { kind: "text", text: markers.answer },
      ];
      const requests: string[] = [];
      const page1 = record("1", 1, [{ kind: "thinking", text: "BROWSER_DURABLE_PAGE1" }]);
      const page2 = record("2", 2, overlapBlocks);
      await replaySocket.hydrateDurableLiveFrameJournal(
        REPLAY_SESSION_ID,
        async (after) => {
          requests.push(after);
          if (after === "0") {
            // This live frame is persisted between journal pages and overlaps page2.
            live().deliver(payload(2, overlapBlocks));
            return {
              frames: [page1], nextCursor: "1", hasMore: true,
              streamClientMessageIds: [clientMessageId], hasTapeProjection: false,
            };
          }
          if (after === "1") {
            return {
              frames: [page2], nextCursor: "2", hasMore: false,
              streamClientMessageIds: [clientMessageId], hasTapeProjection: false,
            };
          }
          return {
            frames: [], nextCursor: null, hasMore: false,
            streamClientMessageIds: [clientMessageId], hasTapeProjection: false,
          };
        },
        async () => {},
      );
      // A later reconcile must start at the shared record cursor and preserve
      // every already-visible process row instead of replaying from zero.
      await replaySocket.hydrateDurableLiveFrameJournal(
        REPLAY_SESSION_ID,
        async (after) => {
          requests.push(after);
          return {
            frames: [], nextCursor: null, hasMore: false,
            streamClientMessageIds: [clientMessageId], hasTapeProjection: false,
          };
        },
        async () => {},
      );
      return {
        markers,
        thinkingCount: session.messages
          .filter((m) => m.role === "thinking")
          .reduce((count, m) => count + (m.text.split(markers.thinking).length - 1), 0),
        toolCount: session.messages.filter((m) =>
          m.role === "tool" && m.output === markers.toolOutput).length,
        answerCount: session.messages.filter((m) =>
          m.role === "assistant" && m.text === markers.answer).length,
        cursor: session._lastFrameSeqByKey?.[sessionKey] ?? -1,
        requests,
      };
    },
    runResumeReplayCompletion: async () => {
      if (!replaySocket.sessions.get(REPLAY_SESSION_ID)) {
        replaySocket.ensureSession(REPLAY_SESSION_ID, REPLAY_AGENT_ID, "resume replay completion");
      }
      const cmid = await window.__replayDrive.openTurn();
      const ws = live();
      const sessionKey = `agent:${REPLAY_AGENT_ID}:webchat:dm:${REPLAY_SESSION_ID}`;
      const peer = { id: REPLAY_SESSION_ID, kind: "dm" };
      const rowId = "srv-browser-resume-row";
      const start = "BROWSER_RESUME_START ";
      const end = " BROWSER_RESUME_END";
      const total = 400;
      const cut = 200;
      const delta = (seq: number) => ({
        type: "outbound.message",
        sessionKey,
        channel: "webchat",
        peer,
        clientMessageId: cmid,
        frameSeq: seq,
        blocks: [{ kind: "text", text: seq === 1 ? start : seq === total ? end : "x", messageId: rowId }],
        isFinal: false,
        ts: seq,
      });
      // Reload shape: the hello snapshot re-reads the running turn's stream from its start
      // (cursor_reset); the tail is still paging over HTTP.
      const dispatchId = "99999999-9999-4999-8999-999999999999";
      const streamKey = `dispatch:${dispatchId}:1`;
      const final = { ...delta(total + 1), blocks: [], isFinal: true };
      const page = (from: number, to: number, more: boolean) => ({
        v: 1, sessionId: REPLAY_SESSION_ID,
        dispatch: {
          id: dispatchId, clientMessageId: cmid, agentId: REPLAY_AGENT_ID, status: "accepted",
          outcome: null, attempt: 1, since: 1, acceptedAt: 1, terminalAt: null,
        },
        streamKey, lastFrameSeq: total + 1, lastFrameAt: total + 1, engineReady: true, turnStatus: null,
        reconcile: null, pendingPermissions: { items: [], completeness: "complete" }, usage: null, credits: null,
        frames: Array.from({ length: to - from + 1 }, (_, i) => from + i)
          .map((seq) => ({ recordId: String(seq), frameSeq: seq, payload: seq > total ? final : delta(seq) })),
        nextAfterSeq: to, hasMore: more, gap: more ? { reason: "cursor_reset" } : null, asOf: total + 2,
      });
      let releaseTail: () => void = () => {};
      replaySnapshotRead = () => new Promise((resolve) => { releaseTail = () => resolve(page(cut + 1, total + 1, false)); });
      ws.deliver({ type: "outbound.session_snapshot", channel: "webchat", peer, snapshot: page(1, cut, true) });
      await new Promise((resolve) => setTimeout(resolve, 0));
      const syncBefore = replaySyncCalls;
      const t0 = performance.now();
      // The tape commit already happened; its completion overtakes the rest of the backlog.
      ws.deliver({
        type: "outbound.message",
        sessionKey,
        channel: "webchat",
        peer,
        clientMessageId: cmid,
        blocks: [],
        isFinal: true,
        meta: { reconcile: "turn_completed", reconcileSource: "tape_commit" },
        // Committed after the whole answer was generated: newer than every backlog frame.
        ts: total + 1,
      });
      releaseTail();
      let settledMs: number | null = null;
      for (let i = 0; i < 200; i++) {
        if (!replaySocket.sessions.get(REPLAY_SESSION_ID)?._sendingInFlight) {
          settledMs = Math.round(performance.now() - t0);
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      const syncCalls = replaySyncCalls - syncBefore;
      // The catch-up already merged the whole stream: the same frames arriving live again
      // must neither grow nor double the row.
      for (let seq = cut + 1; seq <= total; seq++) ws.deliver(delta(seq));
      replaySnapshotRead = async () => null;
      const root = document.querySelector("#timeline-replay-root");
      await new Promise((resolve) => setTimeout(resolve, 300));
      const text = replaySocket.sessions.get(REPLAY_SESSION_ID)?.messages.find((m) => m.id === rowId)?.text ?? "";
      const dom = root?.textContent ?? "";
      return {
        settledMs,
        syncCalls,
        textLength: text.length,
        expectedLength: start.length + (total - 2) + end.length,
        domStartCount: dom.split("BROWSER_RESUME_START").length - 1,
        domEndCount: dom.split("BROWSER_RESUME_END").length - 1,
      };
    },
    runLongAnswerFenceReplay: async () => {
      replaySocket.removeSession(REPLAY_SESSION_ID);
      const session = replaySocket.ensureSession(REPLAY_SESSION_ID, REPLAY_AGENT_ID, "long answer fence replay");
      const clientMessageId = "m-browser-long-answer";
      const sessionKey = `agent:${REPLAY_AGENT_ID}:webchat:dm:${REPLAY_SESSION_ID}`;
      const start = "BROWSER_FENCE_ANSWER_START ";
      const end = " BROWSER_FENCE_ANSWER_END";
      session.messages.push({ id: clientMessageId, role: "user", text: "BROWSER_FENCE_USER", ts: 1, status: "sent" });
      session._sendingInFlight = true;
      session._activeClientMessageId = clientMessageId;
      const deltas = 1025;
      const frames = Array.from({ length: deltas }, (_, i) => ({
        recordId: String(i + 1),
        streamKey: "dispatch:99999999-9999-4999-8999-999999999999:1",
        source: "gateway" as const,
        clientMessageId,
        payload: {
          type: "outbound.message",
          sessionKey,
          frameSeq: i + 1,
          channel: "webchat",
          peer: { id: REPLAY_SESSION_ID, kind: "dm" },
          clientMessageId,
          blocks: [{ kind: "text", text: i === 0 ? start : i === deltas - 1 ? end : "x", messageId: "srv-browser-long-answer" }],
          isFinal: false,
          ts: (i + 1) * 10,
        },
      }));
      const answer = () => session.messages.find((m) => m.id === "srv-browser-long-answer")?.text ?? "";
      replaySocket.applyDurableLiveFrames(REPLAY_SESSION_ID, frames);
      const firstLength = answer().length;
      // Refresh shape: the journal hydrate resets the turn's cursor and replays it from frame one.
      replaySocket.applyDurableLiveFrames(REPLAY_SESSION_ID, frames, [clientMessageId]);
      const root = document.querySelector("#timeline-replay-root");
      for (let i = 0; i < 200 && !root?.textContent?.includes("BROWSER_FENCE_ANSWER_END"); i++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
      const text = answer();
      const dom = root?.textContent ?? "";
      // Leave no in-flight turn behind for later replay-root cases.
      replaySocket.removeSession(REPLAY_SESSION_ID);
      return {
        deltas,
        firstLength,
        replayLength: text.length,
        startCount: text.split("BROWSER_FENCE_ANSWER_START").length - 1,
        endCount: text.split("BROWSER_FENCE_ANSWER_END").length - 1,
        domStartCount: dom.split("BROWSER_FENCE_ANSWER_START").length - 1,
        domEndCount: dom.split("BROWSER_FENCE_ANSWER_END").length - 1,
      };
    },
    runDurableGenerationReset: async () => {
      replaySocket.removeSession(REPLAY_SESSION_ID);
      const session = replaySocket.ensureSession(
        REPLAY_SESSION_ID,
        REPLAY_AGENT_ID,
        "durable container generations",
      );
      const oldClientMessageId = "m-browser-old-container";
      const currentClientMessageId = "m-browser-current-container";
      const sessionKey = `agent:${REPLAY_AGENT_ID}:webchat:dm:${REPLAY_SESSION_ID}`;
      const markers = {
        oldProcess: "BROWSER_OLD_CONTAINER_PROCESS",
        currentProcess: "BROWSER_CURRENT_CONTAINER_PROCESS",
        currentAnswer: "BROWSER_CURRENT_CONTAINER_ANSWER",
      };
      session.messages.push(
        {
          id: oldClientMessageId,
          role: "user",
          text: "BROWSER_OLD_CONTAINER_USER",
          ts: 1,
          status: "sent",
        },
        {
          id: "browser-old-durable-process",
          role: "thinking",
          text: markers.oldProcess,
          ts: 1_000,
          _source: "server",
          _turnOwnerId: oldClientMessageId,
        },
        {
          id: currentClientMessageId,
          role: "user",
          text: "BROWSER_CURRENT_CONTAINER_USER",
          ts: 2,
          status: "sent",
        },
      );
      // IndexedDB persisted this cursor before the running turn moved to a
      // replacement container whose outbound ring starts again at one.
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
          channel: "webchat",
          peer: { id: REPLAY_SESSION_ID, kind: "dm" },
          clientMessageId,
          blocks,
          isFinal,
          ts: Number(recordId) * 1_000,
        },
      });
      const oldStream = "dispatch:77777777-7777-4777-8777-777777777777:1";
      const currentStream = "dispatch:88888888-8888-4888-8888-888888888888:1";
      const requests: string[] = [];
      await replaySocket.hydrateDurableLiveFrameJournal(
        REPLAY_SESSION_ID,
        async (after) => {
          requests.push(after);
          if (after === "0") {
            return {
              frames: [
                record("1", oldStream, oldClientMessageId, 998, [{
                  kind: "thinking", text: markers.oldProcess,
                }]),
                record("2", oldStream, oldClientMessageId, 1_914, [], true),
                record("3", currentStream, currentClientMessageId, 1, [{
                  kind: "thinking", text: markers.currentProcess,
                }]),
                record("4", currentStream, currentClientMessageId, 2, [{
                  kind: "text", text: markers.currentAnswer,
                }]),
              ],
              nextCursor: "4",
              hasMore: false,
              streamClientMessageIds: [oldClientMessageId, currentClientMessageId],
              hasTapeProjection: false,
            };
          }
          return {
            frames: [], nextCursor: null, hasMore: false,
            streamClientMessageIds: [oldClientMessageId, currentClientMessageId],
            hasTapeProjection: false,
          };
        },
        async () => {},
      );
      return {
        markers,
        oldProcessCount: session.messages.filter((message) =>
          message.role === "thinking" && message.text === markers.oldProcess
        ).length,
        currentProcessCount: session.messages.filter((message) =>
          message.role === "thinking" && message.text === markers.currentProcess
        ).length,
        currentAnswerCount: session.messages.filter((message) =>
          message.role === "assistant" && message.text === markers.currentAnswer
        ).length,
        cursor: session._lastFrameSeqByKey?.[sessionKey] ?? -1,
        requests,
      };
    },
    runDurableErrorReplay: async () => {
      const sessionKey = `agent:${REPLAY_AGENT_ID}:webchat:dm:${REPLAY_SESSION_ID}`;
      const record = (
        recordId: string,
        clientMessageId: string,
        detail: string,
      ) => ({
        recordId,
        streamKey: "dispatch:44444444-4444-4444-8444-444444444444:1",
        source: "gateway" as const,
        clientMessageId,
        payload: {
          type: "outbound.error",
          sessionKey,
          frameSeq: 1,
          channel: "webchat",
          peer: { id: REPLAY_SESSION_ID, kind: "dm" },
          clientMessageId,
          code: "upstream_failed",
          message: "任务执行暂时中断，请直接重试本条消息",
          detail,
          isFinal: false,
          ts: 2,
        },
      });
      const seed = (clientMessageId: string) => {
        replaySocket.removeSession(REPLAY_SESSION_ID);
        const session = replaySocket.ensureSession(REPLAY_SESSION_ID, REPLAY_AGENT_ID, "durable error");
        session.messages.push(
          {
            id: clientMessageId,
            role: "user",
            text: "old task",
            ts: 1,
            status: "error",
            _source: "server",
            _routing: { model: "glm-5.2", teamMode: false, effortLevel: null },
          },
          {
            id: `${clientMessageId}-newer`,
            role: "user",
            text: "new task",
            ts: 3,
            status: "sent",
            _source: "server",
          },
        );
        session._lastFrameSeqByKey = { [sessionKey]: 99 };
        session._lastFrameSeq = 99;
        return session;
      };

      replayReportedErrors = 0;
      replaySyncCalls = 0;
      const stoppedId = "m-browser-durable-stop";
      const stopped = seed(stoppedId);
      replaySocket.applyDurableLiveFrames(
        REPLAY_SESSION_ID,
        [record("stop", stoppedId, "本轮已由用户停止。")],
        [stoppedId],
      );
      for (let i = 0; i < 100; i++) {
        if (document.querySelector('#timeline-replay-root output[aria-label="已停止生成"]')) break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      const stoppedError = [...stopped.messages].reverse().find((message) => message.role === "assistant");
      const stopReports = replayReportedErrors;
      const stopSyncs = replaySyncCalls;
      const stopRoot = document.querySelector("#timeline-replay-root");
      const stopStatusCount = stopRoot?.querySelectorAll('output[aria-label="已停止生成"]').length ?? 0;
      const stopAlertCount = stopRoot?.querySelectorAll('[role="alert"]').length ?? 0;
      const stopRetryCount = [...(stopRoot?.querySelectorAll("button") ?? [])]
        .filter((button) => /重试|重新尝试/.test(button.textContent ?? "")).length;
      const stopCancelledCopyCount = (stopRoot?.textContent?.match(/本轮已取消。/g) ?? []).length;

      replayReportedErrors = 0;
      replaySyncCalls = 0;
      const historicalId = "m-browser-durable-historical";
      const historical = seed(historicalId);
      replaySocket.applyDurableLiveFrames(
        REPLAY_SESSION_ID,
        [record("historical", historicalId, "raw provider detail")],
        [historicalId],
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
      return {
        stopErrorCode: stoppedError?._errorCode,
        stopErrorText: stoppedError?.text,
        stopReports,
        stopSyncs,
        stopStatusCount,
        stopAlertCount,
        stopRetryCount,
        stopCancelledCopyCount,
        historicalReports: replayReportedErrors,
        historicalSyncs: replaySyncCalls,
        historicalDecision: historical._automaticRecoveryDecisions?.[historicalId] === true,
      };
    },
    runPhaseAEmptyUnitsReset: async () => {
      replaySocket.removeSession(REPLAY_SESSION_ID);
      const session = replaySocket.ensureSession(
        REPLAY_SESSION_ID,
        REPLAY_AGENT_ID,
        "phase-a empty units reset",
      );
      const clientMessageId = "m-browser-phase-a-reset";
      session._sendingInFlight = true;
      session._activeClientMessageId = clientMessageId;
      const user = {
        id: clientMessageId,
        role: "user" as const,
        text: "BROWSER_PHASE_A_RESET_USER",
        ts: 1,
        status: "sent" as const,
        _source: "server" as const,
        _seq: 1,
        _orderSeq: 1,
        _timelineRecord: true,
        _timelineUnitKey: `outer:${REPLAY_SESSION_ID}:1`,
      };
      session.messages = [
        user,
        {
          id: "browser-phase-a-thinking",
          role: "thinking",
          text: "BROWSER_PHASE_A_RESET_THINKING",
          ts: 2,
          _clientMessageId: clientMessageId,
        },
        {
          id: "browser-phase-a-tool",
          role: "tool",
          text: "",
          toolName: "Bash",
          output: "BROWSER_PHASE_A_RESET_TOOL",
          ts: 3,
          _clientMessageId: clientMessageId,
        },
        {
          id: "browser-phase-a-plan",
          role: "plan",
          text: "BROWSER_PHASE_A_RESET_PLAN",
          ts: 4,
          _clientMessageId: clientMessageId,
        },
      ];
      replaySocket.applyServerMessages(
        REPLAY_SESSION_ID,
        REPLAY_AGENT_ID,
        [
          user,
          {
            id: "browser-phase-a-answer",
            role: "assistant",
            text: "BROWSER_PHASE_A_RESET_ANSWER",
            ts: 5,
            _source: "server",
            _seq: 2,
            _orderSeq: 2,
            _clientMessageId: clientMessageId,
            _turnTapeId: "tape-browser-phase-a",
            _turnTapeSha256: "a".repeat(64),
            _turnTapeComplete: true,
            _dispatchOutcome: "completed",
            _timelineRecord: true,
            _timelineUnitKey: "tape-fallback:tape-browser-phase-a",
            _displayDegraded: true,
            _displayDegradeReason: "records_unpublished",
          },
        ],
        true,
        2,
        {
          serverUpdatedAt: 2,
          historyRevision: 1,
          timelineGeneration: 2,
          completedClientMessageId: clientMessageId,
        },
      );
      replaySocket.applyLiveUnits(REPLAY_SESSION_ID, [], [clientMessageId]);
      await new Promise((resolve) => setTimeout(resolve, 0));
      return {
        sending: session._sendingInFlight === true,
        roles: session.messages.map((message) => message.role),
        thinkingId: session.messages.find((message) => message.id === "browser-phase-a-thinking")?.id,
        toolId: session.messages.find((message) => message.id === "browser-phase-a-tool")?.id,
        planId: session.messages.find((message) => message.id === "browser-phase-a-plan")?.id,
        unpublished: session.messages.some((message) =>
          message.role === "assistant" && message._displayDegradeReason === "records_unpublished"),
      };
    },
    runPhaseAInterleavedAssistantReset: async () => {
      replaySocket.removeSession(REPLAY_SESSION_ID);
      const session = replaySocket.ensureSession(
        REPLAY_SESSION_ID,
        REPLAY_AGENT_ID,
        "phase-a interleaved assistant reset",
      );
      const clientMessageId = "m-browser-phase-a-interleave";
      const user = {
        id: clientMessageId,
        role: "user" as const,
        text: "BROWSER_PHASE_A_INTERLEAVE_USER",
        ts: 1,
        status: "sent" as const,
        _source: "server" as const,
        _seq: 1,
        _orderSeq: 1,
        _timelineRecord: true,
        _timelineUnitKey: `outer:${REPLAY_SESSION_ID}:1`,
      };
      session._sendingInFlight = true;
      session._activeClientMessageId = clientMessageId;
      session.messages = [
        user,
        {
          id: "browser-phase-a-thinking",
          role: "thinking",
          text: "BROWSER_PHASE_A_INTERLEAVE_THINKING",
          ts: 2,
          _clientMessageId: clientMessageId,
        },
        {
          id: "browser-phase-a-a1",
          role: "assistant",
          text: "BROWSER_PHASE_A_INTERLEAVE_A1",
          ts: 3,
          _clientMessageId: clientMessageId,
        },
        {
          id: "browser-phase-a-tool",
          role: "tool",
          text: "",
          toolName: "Bash",
          output: "BROWSER_PHASE_A_INTERLEAVE_TOOL",
          ts: 4,
          _clientMessageId: clientMessageId,
        },
        {
          id: "browser-phase-a-a2",
          role: "assistant",
          text: "BROWSER_PHASE_A_INTERLEAVE_A2",
          ts: 5,
          _clientMessageId: clientMessageId,
        },
      ];
      replaySocket.applyServerMessages(
        REPLAY_SESSION_ID,
        REPLAY_AGENT_ID,
        [
          user,
          {
            id: "browser-phase-a-answer",
            role: "assistant",
            text: "BROWSER_PHASE_A_INTERLEAVE_FALLBACK",
            ts: 5,
            _source: "server",
            _seq: 2,
            _orderSeq: 2,
            _clientMessageId: clientMessageId,
            _turnTapeId: "tape-browser-phase-a-interleave",
            _turnTapeSha256: "a".repeat(64),
            _turnTapeComplete: true,
            _dispatchOutcome: "completed",
            _timelineRecord: true,
            _timelineUnitKey: "tape-fallback:tape-browser-phase-a-interleave",
            _displayDegraded: true,
            _displayDegradeReason: "records_unpublished",
          },
        ],
        true,
        2,
        {
          serverUpdatedAt: 2,
          historyRevision: 1,
          timelineGeneration: 2,
          completedClientMessageId: clientMessageId,
        },
      );
      replaySocket.applyLiveUnits(REPLAY_SESSION_ID, [], [clientMessageId]);
      await new Promise((resolve) => setTimeout(resolve, 0));
      return {
        sending: session._sendingInFlight === true,
        ids: session.messages.filter((message) => !message._hideUnpublishedFallback).map((message) => message.id),
        unpublished: session.messages.some((message) =>
          message.role === "assistant" && message._hideUnpublishedFallback === true),
        a1Text: session.messages.find((message) => message.id === "browser-phase-a-a1")?.text,
        a2Text: session.messages.find((message) => message.id === "browser-phase-a-a2")?.text,
        fallbackText: session.messages.find((message) => message.id === "browser-phase-a-answer")?.text,
      };
    },
    runPhaseALastSegmentIdCollision: async () => {
      replaySocket.removeSession(REPLAY_SESSION_ID);
      const session = replaySocket.ensureSession(
        REPLAY_SESSION_ID,
        REPLAY_AGENT_ID,
        "phase-a last-segment id collision",
      );
      const clientMessageId = "m-browser-phase-a-collide";
      const lastSegmentId = `srv-${REPLAY_SESSION_ID}-main-t1-s1`;
      const user = {
        id: clientMessageId,
        role: "user" as const,
        text: "BROWSER_PHASE_A_COLLIDE_USER",
        ts: 1,
        status: "sent" as const,
        _source: "server" as const,
        _seq: 1,
        _orderSeq: 1,
        _timelineRecord: true,
        _timelineUnitKey: `outer:${REPLAY_SESSION_ID}:1`,
      };
      session._sendingInFlight = true;
      session._activeClientMessageId = clientMessageId;
      session.messages = [
        user,
        {
          id: `srv-${REPLAY_SESSION_ID}-main-t1-s0`,
          role: "assistant",
          text: "BROWSER_PHASE_A_COLLIDE_A1",
          ts: 3,
          _clientMessageId: clientMessageId,
        },
        {
          id: "browser-phase-a-collide-tool",
          role: "tool",
          text: "",
          toolName: "Bash",
          output: "BROWSER_PHASE_A_COLLIDE_TOOL",
          _completed: true,
          ts: 4,
          _clientMessageId: clientMessageId,
        },
        {
          id: lastSegmentId,
          role: "assistant",
          text: "BROWSER_PHASE_A_COLLIDE_FINAL",
          ts: 5,
          _clientMessageId: clientMessageId,
        },
      ];
      replaySocket.applyServerMessages(
        REPLAY_SESSION_ID,
        REPLAY_AGENT_ID,
        [
          user,
          {
            id: lastSegmentId,
            role: "assistant",
            text: "BROWSER_PHASE_A_COLLIDE_A1BROWSER_PHASE_A_COLLIDE_FINAL",
            ts: 5,
            _source: "server",
            _seq: 2,
            _orderSeq: 2,
            _clientMessageId: clientMessageId,
            _turnTapeId: "tape-browser-phase-a-collide",
            _turnTapeSha256: "b".repeat(64),
            _turnTapeComplete: true,
            _dispatchOutcome: "completed",
            _timelineRecord: true,
            _timelineUnitKey: "tape-fallback:tape-browser-phase-a-collide",
            _displayDegraded: true,
            _displayDegradeReason: "records_unpublished",
          },
        ],
        true,
        2,
        {
          serverUpdatedAt: 2,
          historyRevision: 1,
          timelineGeneration: 2,
          completedClientMessageId: clientMessageId,
        },
      );
      replaySocket.applyLiveUnits(REPLAY_SESSION_ID, [], [clientMessageId]);
      await new Promise((resolve) => setTimeout(resolve, 0));
      const unpublishedRow = session.messages.find((message) =>
        message.role === "assistant" && message._displayDegradeReason === "records_unpublished");
      return {
        sending: session._sendingInFlight === true,
        visibleAssistant: session.messages
          .filter((message) => message.role === "assistant" && !message._hideUnpublishedFallback)
          .map((message) => ({ id: message.id, text: message.text })),
        unpublishedRowText: unpublishedRow?.text,
        unpublishedRowHidden: unpublishedRow?._hideUnpublishedFallback === true,
      };
    },
    runPhaseBDeferredLastSegmentIdCollision: async (mode: "deferred" | "exact") => {
      replaySocket.removeSession(REPLAY_SESSION_ID);
      const session = replaySocket.ensureSession(
        REPLAY_SESSION_ID,
        REPLAY_AGENT_ID,
        "phase-b deferred last-segment id collision",
      );
      const clientMessageId = "m-browser-phase-b-defer";
      const firstSegmentId = `srv-${REPLAY_SESSION_ID}-main-t1-s0`;
      const lastSegmentId = `srv-${REPLAY_SESSION_ID}-main-t1-s1`;
      const user = {
        id: clientMessageId,
        role: "user" as const,
        text: "BROWSER_PB_DEFER_USER",
        ts: 1,
        status: "sent" as const,
        _source: "server" as const,
        _seq: 1,
        _orderSeq: 1,
        _timelineRecord: true,
        _timelineUnitKey: `outer:${REPLAY_SESSION_ID}:1`,
      };
      session._sendingInFlight = true;
      session._activeClientMessageId = clientMessageId;
      session.messages = [
        user,
        {
          id: firstSegmentId,
          role: "assistant" as const,
          text: "BROWSER_PB_DEFER_A1",
          ts: 3,
          _clientMessageId: clientMessageId,
        },
        {
          id: "browser-pb-defer-tool",
          role: "tool" as const,
          text: "",
          toolName: "Bash",
          output: "BROWSER_PB_DEFER_TOOL",
          _completed: true,
          ts: 4,
          _clientMessageId: clientMessageId,
        },
        {
          id: lastSegmentId,
          role: "assistant" as const,
          text: "BROWSER_PB_DEFER_FINAL",
          ts: 5,
          _clientMessageId: clientMessageId,
        },
      ];
      // Phase-A: records_unpublished fallback stamped with visible_head.messageId
      // = the LAST assistant segment id (gen-4 collision).
      replaySocket.applyServerMessages(
        REPLAY_SESSION_ID,
        REPLAY_AGENT_ID,
        [
          user,
          {
            id: lastSegmentId,
            role: "assistant" as const,
            text: "BROWSER_PB_DEFER_A1BROWSER_PB_DEFER_FINAL",
            ts: 5,
            _source: "server" as const,
            _seq: 2,
            _orderSeq: 2,
            _clientMessageId: clientMessageId,
            _turnTapeId: "tape-browser-pb-defer",
            _turnTapeSha256: "b".repeat(64),
            _turnTapeComplete: true,
            _dispatchOutcome: "completed" as const,
            _timelineRecord: true,
            _timelineUnitKey: "tape-fallback:tape-browser-pb-defer",
            _displayDegraded: true,
            _displayDegradeReason: "records_unpublished",
          },
        ],
        true,
        2,
        {
          serverUpdatedAt: 2,
          historyRevision: 1,
          timelineGeneration: 2,
          completedClientMessageId: clientMessageId,
        },
      );
      replaySocket.applyLiveUnits(REPLAY_SESSION_ID, [], [clientMessageId]);
      await new Promise((resolve) => setTimeout(resolve, 0));
      // Phase-B: readable s0 + tool + deferred (>1MiB) s1 locator under the
      // same id the live row / Phase-A fallback already used (gen-5).
      const tapeCommon = {
        _source: "server" as const,
        _seq: 3,
        _clientMessageId: clientMessageId,
        _turnTapeId: "tape-browser-pb-defer",
        _turnTapeSha256: "b".repeat(64),
        _turnTapeComplete: true,
        _dispatchOutcome: "completed" as const,
        _timelineRecord: true,
      };
      const deferredPhaseB = [
        user,
        {
          id: firstSegmentId,
          role: "assistant" as const,
          text: "BROWSER_PB_DEFER_A1",
          ts: 3,
          ...tapeCommon,
          _orderSeq: 2,
          _turnTapeOrdinal: 1,
          _timelineUnitKey: "tape:browser-pb-defer:1",
        },
        {
          id: "browser-pb-defer-tape-tool",
          role: "tool" as const,
          text: "",
          toolName: "Bash",
          output: "BROWSER_PB_DEFER_TOOL",
          _completed: true,
          ts: 4,
          ...tapeCommon,
          _orderSeq: 3,
          _turnTapeOrdinal: 2,
          _timelineUnitKey: "tape:browser-pb-defer:2",
        },
        {
          id: lastSegmentId,
          role: "assistant" as const,
          text: "",
          ts: 5,
          ...tapeCommon,
          _orderSeq: 4,
          _turnTapeOrdinal: 3,
          _timelineUnitKey: "tape:browser-pb-defer:3",
          _payloadDeferred: true,
          _payloadBytes: 1_572_864,
        },
      ];
      replaySocket.applyServerMessages(
        REPLAY_SESSION_ID,
        REPLAY_AGENT_ID,
        deferredPhaseB,
        true,
        3,
        {
          serverUpdatedAt: 3,
          historyRevision: 2,
          timelineGeneration: 3,
          completedClientMessageId: clientMessageId,
        },
      );
      replaySocket.applyLiveUnits(REPLAY_SESSION_ID, [], [clientMessageId]);
      await new Promise((resolve) => setTimeout(resolve, 0));
      if (mode === "exact") {
        replaySocket.applyServerMessages(
          REPLAY_SESSION_ID,
          REPLAY_AGENT_ID,
          deferredPhaseB.map((message) =>
            message.id === lastSegmentId
              ? {
                  ...message,
                  text: "BROWSER_PB_DEFER_FINAL_EXACT",
                  _payloadDeferred: undefined,
                  _payloadBytes: undefined,
                }
              : message,
          ),
          true,
          4,
          {
            serverUpdatedAt: 4,
            historyRevision: 3,
            timelineGeneration: 4,
            completedClientMessageId: clientMessageId,
          },
        );
        replaySocket.applyLiveUnits(REPLAY_SESSION_ID, [], [clientMessageId]);
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
      const lastSegment = session.messages.find((message) => message.id === lastSegmentId);
      return {
        sending: session._sendingInFlight === true,
        visibleAssistant: session.messages
          .filter((message) => message.role === "assistant" && !message._hideUnpublishedFallback)
          .map((message) => ({ id: message.id, text: message.text })),
        lastSegmentText: lastSegment?.text,
        lastSegmentDeferred: lastSegment?._payloadDeferred === true,
        lastSegmentHelperText: lastSegment?._unpublishedFallbackLiveText,
        helperFieldGone: !session.messages.some(
          (message) => message._unpublishedFallbackLiveText !== undefined),
      };
    },
    runPhaseBDeferredAgentGroupReset: async () => {
      replaySocket.removeSession(REPLAY_SESSION_ID);
      const session = replaySocket.ensureSession(
        REPLAY_SESSION_ID,
        REPLAY_AGENT_ID,
        "phase-b deferred agent-group reset",
      );
      const clientMessageId = "m-browser-phase-b-reset";
      const user = {
        id: clientMessageId,
        role: "user" as const,
        text: "BROWSER_PHASE_B_RESET_USER",
        ts: 1,
        status: "sent" as const,
        _source: "server" as const,
        _seq: 1,
        _orderSeq: 1,
        _timelineRecord: true,
        _timelineUnitKey: `outer:${REPLAY_SESSION_ID}:1`,
      };
      session.messages = [
        user,
        {
          id: "browser-phase-b-live-thinking",
          role: "thinking",
          text: "BROWSER_PHASE_B_LIVE_THINKING",
          ts: 2,
          _clientMessageId: clientMessageId,
        },
        {
          id: "browser-phase-b-live-ag",
          role: "agent-group",
          text: "BROWSER_PHASE_B_LIVE_AG",
          ts: 4,
          _clientMessageId: clientMessageId,
          _delegateRunId: "run-browser-phase-b",
        },
      ];
      const common = {
        _source: "server" as const,
        _seq: 2,
        _orderSeq: 2,
        _clientMessageId: clientMessageId,
        _turnTapeId: "tape-browser-phase-b",
        _turnTapeSha256: "b".repeat(64),
        _turnTapeComplete: true,
        _dispatchOutcome: "completed" as const,
        _timelineRecord: true,
      };
      replaySocket.applyServerMessages(
        REPLAY_SESSION_ID,
        REPLAY_AGENT_ID,
        [
          user,
          {
            id: "browser-phase-b-tape-thinking",
            role: "thinking",
            text: "BROWSER_PHASE_B_TAPE_THINKING",
            ts: 2,
            ...common,
            _turnTapeOrdinal: 1,
            _timelineUnitKey: "tape:browser-phase-b:1",
          },
          {
            id: "browser-phase-b-tape-ag",
            role: "agent-group",
            text: "",
            ts: 4,
            ...common,
            _turnTapeOrdinal: 2,
            _timelineUnitKey: "tape:browser-phase-b:2",
            _payloadDeferred: true,
            _payloadBytes: 1_572_864,
            _delegateRunId: "run-browser-phase-b",
          },
          {
            id: "browser-phase-b-answer",
            role: "assistant",
            text: "BROWSER_PHASE_B_RESET_ANSWER",
            ts: 5,
            ...common,
            _turnTapeOrdinal: 3,
            _timelineUnitKey: "tape:browser-phase-b:3",
          },
        ],
        true,
        2,
        {
          serverUpdatedAt: 3,
          historyRevision: 2,
          timelineGeneration: 3,
          completedClientMessageId: clientMessageId,
        },
      );
      replaySocket.applyLiveUnits(REPLAY_SESSION_ID, [], [clientMessageId]);
      await new Promise((resolve) => setTimeout(resolve, 0));
      const deferred = session.messages.find((message) => message.id === "browser-phase-b-tape-ag");
      return {
        sending: session._sendingInFlight === true,
        roles: session.messages.map((message) => message.role),
        liveAgentGroupId: session.messages.find((message) => message.id === "browser-phase-b-live-ag")?.id,
        deferredAgentGroupId: deferred?._payloadDeferred === true ? deferred.id : undefined,
        tapeThinkingId: session.messages.find((message) => message.id === "browser-phase-b-tape-thinking")?.id,
        liveThinkingKept: session.messages.some((message) => message.id === "browser-phase-b-live-thinking"),
        unpublished: session.messages.some((message) =>
          message.role === "assistant" && message._displayDegradeReason === "records_unpublished"),
        payloadBytes: deferred?._payloadBytes,
      };
    },
    runShadowTwoThinkingExact: async () => {
      window.__OC_TIMELINE_LIFECYCLE_V1 = "shadow";
      window.__OC_TIMELINE_LIFECYCLE_SHADOW_FORCE = true;
      resetShadowStatsForTests();
      replaySocket.removeSession(REPLAY_SESSION_ID);
      const session = replaySocket.ensureSession(
        REPLAY_SESSION_ID,
        REPLAY_AGENT_ID,
        "shadow two thinking",
      );
      const cmid = "m-browser-t56";
      const ident = (role: ChatMessage["role"], key: string) => timelineIdentity(cmid, role, key);
      const liveThinkA: ChatMessage = {
        id: "t56-live-a",
        role: "thinking",
        text: "T56_THINK_A",
        ts: 2,
        _clientMessageId: cmid,
        _lifecycle: "live_closed",
        _lifecycleEpoch: packEpoch(EPOCH_BAND.LIVE, 0, 10, 0),
        _timelineProcessKey: "seg:10:recA",
        _timelineIdentity: ident("thinking", "seg:10:recA"),
      };
      const liveTool: ChatMessage = {
        id: "t56-live-tool",
        role: "tool",
        text: "",
        toolName: "Bash",
        output: "ok",
        ts: 3,
        _clientMessageId: cmid,
        blockId: "t56-tool",
        _lifecycle: "live_closed",
        _lifecycleEpoch: packEpoch(EPOCH_BAND.LIVE, 0, 20, 0),
        _timelineProcessKey: "t56-tool",
        _timelineIdentity: ident("tool", "t56-tool"),
      };
      const liveThinkB: ChatMessage = {
        id: "t56-live-b",
        role: "thinking",
        text: "T56_THINK_B",
        ts: 4,
        _clientMessageId: cmid,
        _lifecycle: "live_closed",
        _lifecycleEpoch: packEpoch(EPOCH_BAND.LIVE, 0, 40, 0),
        _timelineProcessKey: "seg:40:recB",
        _timelineIdentity: ident("thinking", "seg:40:recB"),
      };
      const user: ChatMessage = {
        id: cmid,
        role: "user",
        text: "T56_USER",
        ts: 1,
        status: "sent",
        _source: "server",
        _timelineRecord: true,
      };
      session.messages = [user, liveThinkA, liveTool, liveThinkB];
      const common = {
        _source: "server" as const,
        _clientMessageId: cmid,
        _turnTapeId: "tape-t56",
        _turnTapeComplete: true,
        _timelineRecord: true,
      };
      replaySocket.applyServerMessages(
        REPLAY_SESSION_ID,
        REPLAY_AGENT_ID,
        [
          user,
          {
            ...common,
            id: "t56-exact-a",
            role: "thinking",
            text: "T56_THINK_A",
            ts: 2,
            _lifecycle: "exact_displayable",
            _lifecycleEpoch: packEpoch(EPOCH_BAND.TAPE, 0, 1, 1),
            _timelineProcessKey: "seg:10:recA",
            _timelineIdentity: ident("thinking", "seg:10:recA"),
          },
          {
            ...common,
            id: "t56-exact-tool",
            role: "tool",
            text: "",
            toolName: "Bash",
            output: "ok",
            ts: 3,
            blockId: "t56-tool",
            _lifecycle: "exact_displayable",
            _lifecycleEpoch: packEpoch(EPOCH_BAND.TAPE, 0, 2, 1),
            _timelineProcessKey: "t56-tool",
            _timelineIdentity: ident("tool", "t56-tool"),
          },
          {
            ...common,
            id: "t56-exact-b",
            role: "thinking",
            text: "T56_THINK_B",
            ts: 4,
            _lifecycle: "exact_displayable",
            _lifecycleEpoch: packEpoch(EPOCH_BAND.TAPE, 0, 3, 1),
            _timelineProcessKey: "seg:40:recB",
            _timelineIdentity: ident("thinking", "seg:40:recB"),
          },
          {
            ...common,
            id: "t56-answer",
            role: "assistant",
            text: "T56_ANSWER",
            ts: 5,
            _lifecycle: "exact_displayable",
            _lifecycleEpoch: packEpoch(EPOCH_BAND.TAPE, 0, 4, 1),
            _timelineProcessKey: "",
            _timelineIdentity: ident("assistant", ""),
          },
        ],
        true,
        2,
        {
          serverUpdatedAt: 4,
          historyRevision: 2,
          timelineGeneration: 3,
          completedClientMessageId: cmid,
        },
      );
      replaySocket.applyLiveUnits(REPLAY_SESSION_ID, [], [cmid]);
      await new Promise((resolve) => setTimeout(resolve, 0));
      const thinking = session.messages.filter((message) => message.role === "thinking");
      const projected = projectTimeline([
        user, liveThinkA, liveTool, liveThinkB,
        ...session.messages.filter((message) => message._source === "server"),
      ]);
      const projectedThinking = projected.filter((message) => message.role === "thinking");
      return {
        thinkingIds: thinking.map((message) => message.id),
        thinkingKeys: projectedThinking.map((message) => message._timelineProcessKey || ""),
        merged: projectedThinking.length !== 2,
        shadowMismatch: lastShadowFor("full")?.mismatchCount ?? -1,
        liveUnitsMismatch: lastShadowFor("live-units")?.mismatchCount ?? -1,
      };
    },
    runShadowPermissionReset: async () => {
      window.__OC_TIMELINE_LIFECYCLE_V1 = "shadow";
      window.__OC_TIMELINE_LIFECYCLE_SHADOW_FORCE = true;
      resetShadowStatsForTests();
      replaySocket.removeSession(REPLAY_SESSION_ID);
      const session = replaySocket.ensureSession(
        REPLAY_SESSION_ID,
        REPLAY_AGENT_ID,
        "shadow permission reset",
      );
      const cmid = "m-browser-t57";
      const user: ChatMessage = {
        id: cmid,
        role: "user",
        text: "T57_USER",
        ts: 1,
        status: "sent",
        _source: "server",
        _timelineRecord: true,
      };
      const permission: ChatMessage = {
        id: "t57-permission",
        role: "permission",
        text: "T57_PERMISSION",
        ts: 2,
        requestId: "req-t57",
        _clientMessageId: cmid,
        _turnOwnerId: cmid,
        _lifecycle: "live_open",
        _lifecycleEpoch: packEpoch(EPOCH_BAND.LIVE, 0, 1, 0),
        _timelineProcessKey: "req-t57",
        _timelineIdentity: timelineIdentity(cmid, "permission", "req-t57"),
      };
      session.messages = [user, permission];
      replaySocket.applyServerMessages(
        REPLAY_SESSION_ID,
        REPLAY_AGENT_ID,
        [
          user,
          {
            id: "t57-answer",
            role: "assistant",
            text: "T57_ANSWER",
            ts: 3,
            _source: "server",
            _clientMessageId: cmid,
            _turnTapeId: "tape-t57",
            _turnTapeComplete: true,
            _timelineRecord: true,
            _displayDegraded: true,
            _displayDegradeReason: "records_unpublished",
            _lifecycle: "phase_a",
            _lifecycleEpoch: packEpoch(EPOCH_BAND.TAPE, 0, 1, 0),
            _timelineProcessKey: "",
            _timelineIdentity: timelineIdentity(cmid, "assistant", ""),
          },
        ],
        true,
        2,
        {
          serverUpdatedAt: 2,
          historyRevision: 1,
          timelineGeneration: 2,
          completedClientMessageId: cmid,
        },
      );
      const preReset = session.messages.slice();
      replaySocket.applyLiveUnits(REPLAY_SESSION_ID, [], [cmid]);
      await new Promise((resolve) => setTimeout(resolve, 0));
      const liveShadow = lastShadowFor("live-units");
      const permId = timelineIdentity(cmid, "permission", "req-t57");
      const shadowHit = liveShadow?.mismatches.find((row) => row.identity === permId);
      // 投影器直接证据:与 socket live-units 入口同一输入([...preReset, ...mapped],mapped 为空)。
      // 原写法只靠 shadow mismatch 的 newKeep 推断投影器保留,那依赖旧 reset 路径丢 permission;
      // INC-20260903-PENDING-PERMISSION-LOST 起旧路径也保留未决 permission,新旧一致 → 无
      // mismatch,不能再把「没有 mismatch」误判为投影器丢行。
      const projected = projectTimeline(preReset);
      const projectedPermission = projected.find((message) => identityOf(message) === permId);
      return {
        permissionKeptOld: session.messages.some((message) => message.role === "permission"),
        permissionKeptProjected: Boolean(projectedPermission),
        projectedLifecycle: projectedPermission ? lifecycleOf(projectedPermission) : "none",
        shadowEntry: liveShadow?.entry ?? "none",
        shadowNewKeep: shadowHit ? shadowHit.newKeep === true : true,
        shadowAgreed: !shadowHit,
      };
    },
    runShadowDualSlotAndEpoch: async () => {
      window.__OC_TIMELINE_LIFECYCLE_V1 = "shadow";
      window.__OC_TIMELINE_LIFECYCLE_SHADOW_FORCE = true;
      resetShadowStatsForTests();
      const cmid = "m-browser-t58";
      const dual: ChatMessage[] = [];
      for (let i = 0; i < 6; i++) {
        const key = `run-t58-${i}`;
        dual.push({
          id: `t58-live-${i}`,
          role: "agent-group",
          text: `T58_LIVE_${i}`,
          ts: 10 + i,
          _clientMessageId: cmid,
          _delegateRunId: key,
          _lifecycle: "live_closed",
          _lifecycleEpoch: packEpoch(EPOCH_BAND.LIVE, 0, 10 + i, 0),
          _timelineProcessKey: key,
          _timelineIdentity: timelineIdentity(cmid, "agent-group", key),
        });
        dual.push({
          id: `t58-stub-${i}`,
          role: "agent-group",
          text: "",
          ts: 20 + i,
          _source: "server",
          _clientMessageId: cmid,
          _delegateRunId: key,
          _payloadDeferred: true,
          _payloadBytes: 1_048_576,
          _lifecycle: "exact_deferred",
          _lifecycleEpoch: packEpoch(EPOCH_BAND.TAPE, 0, 20 + i, 0),
          _timelineProcessKey: key,
          _timelineIdentity: timelineIdentity(cmid, "agent-group", key),
        });
      }
      const projectedDual = projectTimeline(dual);
      const newer: ChatMessage = {
        id: "t58-101",
        role: "thinking",
        text: "AB",
        ts: 1,
        _clientMessageId: cmid,
        _lifecycle: "live_open",
        _lifecycleEpoch: packEpoch(EPOCH_BAND.LIVE, 0, 101, 0),
        _timelineProcessKey: "t58-th",
        _timelineIdentity: timelineIdentity(cmid, "thinking", "t58-th"),
      };
      const older: ChatMessage = {
        ...newer,
        id: "t58-100",
        text: "A",
        _lifecycleEpoch: packEpoch(EPOCH_BAND.LIVE, 0, 100, 0),
      };
      const outOfOrder = projectTimeline([newer, older]);
      const exact: ChatMessage = {
        id: "t58-exact",
        role: "agent-group",
        text: "hydrated",
        ts: 30,
        _source: "server",
        _clientMessageId: cmid,
        _delegateRunId: "run-t58-0",
        _lifecycle: "exact_displayable",
        _lifecycleEpoch: packEpoch(EPOCH_BAND.TAPE, 0, 20, 1),
        _timelineProcessKey: "run-t58-0",
        _timelineIdentity: timelineIdentity(cmid, "agent-group", "run-t58-0"),
      };
      const afterRange = projectTimeline([...dual, exact]).filter(
        (message) => identityOf(message) === timelineIdentity(cmid, "agent-group", "run-t58-0"),
      );
      const user: ChatMessage = {
        id: cmid, role: "user", text: "T58", ts: 1, _source: "server", _timelineRecord: true,
      };
      mergeFullServerWins([user, ...dual.filter((row) => row._source === "server")], [user, ...dual]);
      applyServerIncremental([user, dual[0]!], [dual[1]!]);
      replaySocket.removeSession(REPLAY_SESSION_ID);
      const session = replaySocket.ensureSession(REPLAY_SESSION_ID, REPLAY_AGENT_ID, "t58 shadow");
      session.messages = [user, dual[0]!];
      replaySocket.applyLiveUnits(REPLAY_SESSION_ID, [], [cmid]);
      replaySocket.applyDurableLiveFrames(REPLAY_SESSION_ID, [], [cmid]);
      const stats = getShadowStats();
      const entriesSampled = (["full", "incremental", "live-units", "durable-frames"] as const)
        .filter((entry) => stats.byEntry[entry].samples > 0);
      const p95TotalMs = Math.max(
        ...entriesSampled.map((entry) => stats.byEntry[entry].p95TotalMs),
        0,
      );
      return {
        dualSlotLive: projectedDual.filter((message) => lifecycleOf(message) === "live_closed").length,
        dualSlotStubs: projectedDual.filter((message) => lifecycleOf(message) === "exact_deferred").length,
        outOfOrderText: outOfOrder[0]?.text ?? "",
        exactAfterRange: afterRange.length,
        entriesSampled: [...entriesSampled],
        p95TotalMs,
      };
    },
    runWeiboErrorGuidance: async () => ({
      actionFailed: connectorErrorText("WEIBO_ACTION_FAILED"),
      loginExpired: connectorErrorText("LOGIN_EXPIRED_ACCOUNT"),
      mediaUpload: connectorErrorText("WEIBO_WRITE_MEDIA_UPLOAD"),
    }),
    runPaperHintUserBubble: async () => {
      replaySocket.removeSession(REPLAY_SESSION_ID);
      const session = replaySocket.ensureSession(
        REPLAY_SESSION_ID,
        REPLAY_AGENT_ID,
        "paper-hint displayText",
      );
      const clientMessageId = "m-browser-paper-hint";
      const marker = "【OpenClaude 论文任务系统提示】";
      const original = "CRISPR 论文";
      const user = {
        id: clientMessageId,
        role: "user" as const,
        text: original,
        ts: 1,
        status: "sent" as const,
        _source: "server" as const,
        _seq: 1,
        _orderSeq: 1,
        _modelText: `${original}\n\n---\n${marker}\nprobe`,
        _timelineRecord: true,
        _timelineUnitKey: `outer:${REPLAY_SESSION_ID}:1`,
      };
      session.messages = [user];
      replaySocket.applyServerMessages(
        REPLAY_SESSION_ID,
        REPLAY_AGENT_ID,
        [user],
        true,
        1,
        {
          serverUpdatedAt: 1,
          historyRevision: 1,
          timelineGeneration: 1,
          completedClientMessageId: clientMessageId,
        },
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
      const row = session.messages.find((message) => message.id === clientMessageId);
      return { text: row?.text ?? "", modelText: row?._modelText };
    },
  };
}

// ── T23 会话内切模型(唯一入口)──────────────────────────────────────────────
//
// ModelSelector 是会话内换模型的唯一入口,候选项是 Radix DropdownMenuItem —— 而
// 2026-07-18 附件事故的根因类别正是"菜单项在受信点击派发过程中被同步卸载,杀死
// post-dispatch 副作用",对**任何** DropdownMenuItem 内的副作用都成立。jsdom 的
// fireEvent 不走 Radix 的 pointerdown→pointerup→select 真实序列,这一类物理上测不出。
//
// 这里 mount 的是生产组件本体;onSelect 回填 selectedId 与线上 App 的 selectModel
// 同构(用户可见事实 = 点完之后顶栏显示的就是新模型)。
const MODEL_MARKERS = {
  current: "MODEL_CURRENT_ALPHA",
  target: "MODEL_TARGET_BETA",
  degraded: "MODEL_DEGRADED_GAMMA",
} as const;
const MODEL_IDS = { current: "m-alpha", target: "m-beta", degraded: "m-gamma" } as const;
window.__modelFixture = { markers: { ...MODEL_MARKERS }, ids: { ...MODEL_IDS } };

function ModelSelectorProbe() {
  const [selectedId, setSelectedId] = useState<string>(MODEL_IDS.current);
  return (
    <ModelSelector
      models={[
        { id: MODEL_IDS.current, display_name: MODEL_MARKERS.current },
        { id: MODEL_IDS.target, display_name: MODEL_MARKERS.target },
        { id: MODEL_IDS.degraded, display_name: MODEL_MARKERS.degraded, degraded: true },
      ]}
      selectedId={selectedId}
      onSelect={(id) => {
        window.__modelPicks.push(id);
        setSelectedId(id);
      }}
    />
  );
}

createRoot(document.getElementById("model-selector-root")!).render(
  <StrictMode><ModelSelectorProbe /></StrictMode>,
);

// ── T24 markdown 富块(mermaid)────────────────────────────────────────────────
//
// 助手回复 99% 经 markdown,而 MarkdownImpl 里 ```mermaid 走的是完全独立的分支
// (dynamic import → parse → render → dangerouslySetInnerHTML)。它此前**零测试**:
// jsdom 没有 SVG 布局,mermaid 在那里既画不出图也量不了,只能在真浏览器里证明。
// 两个用户可见事实:①语法有效 → 真出图;②流式半截/语法错 → 回退可读源码,
// 既不白屏、也不留"渲染中"占位、更不把 mermaid 的错误图注入 <body>。
const MERMAID_OK = ["```mermaid", "graph TD; MERMAIDOKSTART-->MERMAIDOKEND;", "```"].join("\n");
const MERMAID_WIDE = [
  "```mermaid",
  "flowchart LR",
  "  subgraph G1[第一阶段]",
  "    A[需求收集与拆解] --> B[方案设计评审] --> C[核心模块开发] --> D[集成联调测试]",
  "  end",
  "  subgraph G2[第二阶段]",
  "    E[灰度发布验证] --> F[全量流量切换] --> G[监控指标巡检] --> H[复盘文档归档]",
  "  end",
  "  D --> E",
  "```",
].join("\n");
const MERMAID_BROKEN = ["```mermaid", "MERMAIDBROKENSOURCE {{{ not a diagram", "```"].join("\n");

createRoot(document.getElementById("markdown-rich-root")!).render(
  <StrictMode>
    <div data-testid="mermaid-ok"><Markdown>{MERMAID_OK}</Markdown></div>
    <div data-testid="mermaid-wide"><Markdown>{MERMAID_WIDE}</Markdown></div>
    <div data-testid="mermaid-broken"><Markdown>{MERMAID_BROKEN}</Markdown></div>
  </StrictMode>,
);

// PR1 Codex 密度门：真实 Sidebar（活跃竖条 / 顶栏入口权重），与 #root Composer、
// #tool-card-polish-root ToolCard 一起由 T41 在 1440/390 明暗主题下锁 class 契约。
const DENSITY_USER: User = {
  id: "density-user",
  displayName: "密度验收",
  roles: ["user"],
  role: "admin",
};
(window as unknown as { __densityGalleryOpens: number }).__densityGalleryOpens = 0;
createRoot(document.getElementById("codex-density-root")!).render(
  <StrictMode>
    <div style={{ height: 640 }}>
      <Sidebar
        sessionData={{
          sessions: [
            {
              id: "density-active",
              title: "密度验收活跃会话",
              ownerUserId: DENSITY_USER.id,
              createdAt: Date.now() - 8 * 60_000,
              lastAt: Date.now(),
              updatedAt: new Date().toISOString(),
              messageCount: 3,
              lastMessagePreview: "浏览器契约：摘要不应显示",
            },
            {
              id: "density-idle",
              title: "密度验收空闲会话",
              ownerUserId: DENSITY_USER.id,
              createdAt: Date.now() - 8 * 60_000,
              lastAt: Date.now(),
              updatedAt: new Date().toISOString(),
              messageCount: 1,
            },
          ],
          activeId: "density-active",
        }}
        sessionActions={{
          onSelect: () => {},
          onNew: () => {},
          onRename: () => {},
          onDelete: () => {},
        }}
        workspaceNav={{
          onOpenExperts: () => {},
          onOpenSkills: () => {},
          onOpenPlugins: () => {},
        }}
        account={{
          user: DENSITY_USER,
          onOpenTutorial: () => {
            (window as unknown as { __densityGalleryOpens: number }).__densityGalleryOpens += 1;
          },
          onOpenOrg: () => {},
          onOpenAccount: () => {},
          onOpenMediaTasks: () => {},
          showAdmin: true,
          theme: "light",
          onCycleTheme: () => {},
        }}
      />
    </div>
  </StrictMode>,
);

// INC-20260821-SESSION-LIST-NUL-READ-STORM:服务端 unread=false 回执到达前，
// 流式/session-list 快照会持续给出全新的 sessions 数组。真实 hook 必须只发一个
// mark-read；T44 在真 Chromium 里连续重渲染并统计真实 fetch。
function UnreadMarkReadProbe() {
  const [, setRevision] = useState(0);
  const [phase, setPhase] = useState<"running" | "terminal">("running");
  const authRef = useRef(createMemoryAuthSession(() => {}, "unread-browser-token"));
  useUnreadSessions({
    sessions: [
      phase === "running"
        ? { id: "unread-browser", title: "未读请求风暴探针", unread: true, runState: "running" }
        : {
            id: "unread-browser",
            title: "未读请求风暴探针",
            unread: true,
            runState: "idle",
            lastOutcome: "completed",
          },
    ],
    activeId: "unread-browser",
    userId: "unread-browser-user",
    auth: authRef.current,
  });
  useLayoutEffect(() => {
    window.__rerenderUnreadProbe = () => setRevision((value) => value + 1);
    window.__completeUnreadProbe = () => setPhase("terminal");
  }, []);
  return <output data-testid="unread-request-probe">ready</output>;
}
createRoot(document.getElementById("unread-request-root")!).render(
  <StrictMode><UnreadMarkReadProbe /></StrictMode>,
);

// PR2 设置壳：默认关闭，避免 Dialog 盖住其余 harness。T42 用受信点击打开后
// 锁 390 单列不横溢 / 五分区可切 / 1440 竖导航 168px。
function SettingsShellProbe() {
  const [open, setOpen] = useState(false);
  return (
    <TooltipProvider>
      <button type="button" onClick={() => setOpen(true)}>
        打开设置壳
      </button>
      <SettingsCenter
        open={open}
        auth={createMemoryAuthSession(() => {}, "settings-shell-token")}
        agentId="main"
        agents={[{ id: "main", name: "全能助手" }]}
        user={DENSITY_USER}
        theme="light"
        onClose={() => setOpen(false)}
        onSetTheme={() => {}}
        onOpenMemory={() => {}}
        onOpenManage={() => {}}
        onOpenRepo={() => {}}
        initialSection="about"
      />
    </TooltipProvider>
  );
}
createRoot(document.getElementById("settings-shell-root")!).render(
  <StrictMode>
    <SettingsShellProbe />
  </StrictMode>,
);


// ── T73 / OCV5-428: cold-start queue. A message that waits for the container (transport open,
// relay not ready, then 4503 starting) must show the connection state; 「思考中」 only after the
// server's admission ACK. Own socket + own fake transport so the shared replay socket is untouched.
const COLD_SESSION_ID = "cold-start-queue";
class ColdStartWebSocket {
  static latest: ColdStartWebSocket | null = null;
  readyState = 0;
  bufferedAmount = 0;
  sent: string[] = [];
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onclose: ((ev: { code: number; reason: string }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  constructor(_url: string, _protocols?: string[]) {
    ColdStartWebSocket.latest = this;
    setTimeout(() => {
      this.readyState = 1;
      this.onopen?.({});
    }, 0);
  }
  send(data: string): void {
    this.sent.push(data);
    try {
      const frame = JSON.parse(data) as { type?: string; id?: number };
      if (frame?.type === "ping") setTimeout(() => this.deliver({ type: "pong", id: frame.id }), 0);
    } catch {
      /* 非 JSON 帧忽略 */
    }
  }
  close(code = 1000, reason = ""): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }
  deliver(frame: unknown): void {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
}
const coldStartSocket = new ChatSocket({
  getToken: () => "harness-cold-start",
  getAuthEpoch: () => 0,
  silentRefresh: async (epoch) => ({ kind: "transient" as const, epoch, retryAfterMs: 1000 }),
  onAuthExpired: () => {},
  defaultAgentId: REPLAY_AGENT_ID,
});
coldStartSocket.ensureSession(COLD_SESSION_ID, REPLAY_AGENT_ID, "冷启动会话");

function ColdStartQueueProbe() {
  const [scroller, setScroller] = useState<HTMLDivElement | null>(null);
  const snap = useSyncExternalStore(coldStartSocket.subscribe, coldStartSocket.getSnapshot);
  void snap.version;
  const session = snap.sessions.get(COLD_SESSION_ID);
  const sending = coldStartSocket.isSessionBusy(COLD_SESSION_ID);
  // Same gating as App.tsx turnActivity (OCV5-428).
  const dispatch = coldStartSocket.getDispatchStatus(COLD_SESSION_ID);
  const turnActivity = session && (session._sendingInFlight || dispatch)
    ? { dispatch, startedAt: session._turnStartedAt ?? null, agentName: "助手" }
    : null;
  return (
    <div ref={setScroller} className="chat-scroll-area timeline-scroll-probe" data-testid="cold-start-queue-probe">
      <MessageList
        messages={session?.messages ?? []}
        sending={sending}
        turnActivity={turnActivity}
        cb={{}}
        onRespondPermission={() => {}}
        scrollParent={scroller}
        historyGeneration={`cold::${COLD_SESSION_ID}`}
      />
    </div>
  );
}

createRoot(document.getElementById("cold-start-queue-root")!).render(
  <StrictMode><ColdStartQueueProbe /></StrictMode>,
);

let coldStartOriginalWebSocket: typeof WebSocket | null = null;
const coldStartWaitOpen = async (previous: ColdStartWebSocket | null) => {
  for (let i = 0; i < 100; i++) {
    const ws = ColdStartWebSocket.latest;
    if (ws && ws !== previous && ws.readyState === 1) return ws;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("冷启动探针传输未打开");
};
(window as unknown as { __coldStartDrive: unknown }).__coldStartDrive = {
  /** Bridge accepted the socket, ensureRunning still waiting: no relay_ready. */
  connectWithoutRelay: async () => {
    coldStartOriginalWebSocket = window.WebSocket;
    (window as unknown as { WebSocket: unknown }).WebSocket = ColdStartWebSocket;
    coldStartSocket.setGateReady(true);
    coldStartSocket.start();
    await coldStartWaitOpen(null);
  },
  send: () => {
    coldStartSocket.sendMessage({
      sessId: COLD_SESSION_ID,
      agentId: REPLAY_AGENT_ID,
      text: "COLD_START_QUEUED_MESSAGE",
      model: "glm-5.2",
    });
  },
  /** The master gives up for now: 4503 {reason:"starting"}. */
  closeStarting: () => {
    ColdStartWebSocket.latest?.close(4503, JSON.stringify({ retryAfterSec: 5, reason: "starting" }));
  },
  /** Container ready: reconnect, relay_ready flushes the queue. Returns the sent clientMessageId. */
  reconnectReady: async () => {
    const previous = ColdStartWebSocket.latest;
    coldStartSocket.retryConnectNow();
    const ws = await coldStartWaitOpen(previous);
    ws.deliver(relayReadyFrame);
    for (let i = 0; i < 100; i++) {
      for (const raw of ws.sent) {
        const frame = JSON.parse(raw) as { type?: string; clientMessageId?: string };
        if (frame.type === "inbound.message" && frame.clientMessageId) return frame.clientMessageId;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error("relay 就绪后排队消息没有发出");
  },
  admit: (clientMessageId: string) => {
    ColdStartWebSocket.latest?.deliver({
      type: "outbound.ack",
      admitted: true,
      peer: { id: COLD_SESSION_ID, kind: "dm" },
      clientMessageId,
    });
  },
  finish: () => {
    coldStartSocket.stop();
    if (coldStartOriginalWebSocket) {
      (window as unknown as { WebSocket: unknown }).WebSocket = coldStartOriginalWebSocket;
      coldStartOriginalWebSocket = null;
    }
  },
};
