import { connectorErrorText } from "../../src/lib/connectors";
import {
  admittedAckFrame,
  legacyRetryStatusFrame,
  REPLAY_AGENT_ID,
  REPLAY_MARKERS,
  REPLAY_SESSION_ID,
  relayReadyFrame,
  replayTurnFrames,
} from "../fixtures/turnReplay";
import type { ReplayDriveContext } from "./replaySocketHarness";
import "./windowGlobals";

export function createBasicReplayDrive(ctx: ReplayDriveContext) {
  const { replaySocket, live, HarnessWebSocket, rerenderEvent: REPLAY_RERENDER_EVENT } = ctx;
  let pushed = 0;
  let frames: ReturnType<typeof replayTurnFrames> = [];
  let activeClientMessageId: string | undefined;

  return {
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
    pushEngineStartupStatus: (status: "engine_starting" | "engine_resuming") => {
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
    ageTurnClock: (ms: number) => {
      const session = replaySocket.sessions.get(REPLAY_SESSION_ID);
      if (!session || !session._sendingInFlight) {
        throw new Error("回合计时回拨前没有真实在途 turn");
      }
      if (session._turnStartedAt != null) session._turnStartedAt -= ms;
      if (session._lastFrameAt !== undefined) session._lastFrameAt -= ms;
      replaySocket.scheduleNotify({ immediate: true });
      window.dispatchEvent(new Event(REPLAY_RERENDER_EVENT));
    },
    pushDetachedSnapshot: (status: null | "engine_starting") => {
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
    pushModelThinking: (active: boolean) => {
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
      ctx.state.snapshotRead = () => new Promise((resolve) => { releaseTail = () => resolve(page(cut + 1, total + 1, false)); });
      ws.deliver({ type: "outbound.session_snapshot", channel: "webchat", peer, snapshot: page(1, cut, true) });
      await new Promise((resolve) => setTimeout(resolve, 0));
      const syncBefore = ctx.state.syncCalls;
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
      const syncCalls = ctx.state.syncCalls - syncBefore;
      // The catch-up already merged the whole stream: the same frames arriving live again
      // must neither grow nor double the row.
      for (let seq = cut + 1; seq <= total; seq++) ws.deliver(delta(seq));
      ctx.state.snapshotRead = async () => null;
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
