import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { MessageList } from "../../src/components/MessageRenderer";
import { SessionTimelineBoundary } from "../../src/components/SessionTimelineBoundary";
import { extractLatestTodos, PinnedTaskTracker } from "../../src/components/chat/PinnedTaskTracker";
import ocv570TimelineFixture from "../../src/components/chat/__fixtures__/ocv5-70-timeline-repro.json";
import type { ChatMessage } from "../../src/lib/chat/model";
import { repairPostFinalProcessOrder } from "../../src/lib/chat/order";
import { ChatSocket } from "../../src/lib/chat/socket";
import {
  applyServerIncremental,
  mergeFullServerWins,
  stableSortByTs,
} from "../../src/lib/persist";
import "./windowGlobals";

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

export function mountHudAndOrderProbes(): void {
  let hudProbeMounted = false;
  window.__mountHudProbe = () => {
    if (hudProbeMounted) return;
    hudProbeMounted = true;
    createRoot(document.getElementById("hud-refresh-root")!).render(
      <StrictMode><HudRefreshProbe /></StrictMode>,
    );
  };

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
}
