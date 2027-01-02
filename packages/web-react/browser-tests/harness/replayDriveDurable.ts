import { REPLAY_AGENT_ID, REPLAY_SESSION_ID } from "../fixtures/turnReplay";
import type { ReplayDriveContext } from "./replaySocketHarness";
import "./windowGlobals";

export function createDurableReplayDrive(ctx: ReplayDriveContext) {
  const { replaySocket } = ctx;
  return {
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

      ctx.state.reportedErrors = 0;
      ctx.state.syncCalls = 0;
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
      const stopReports = ctx.state.reportedErrors;
      const stopSyncs = ctx.state.syncCalls;
      const stopRoot = document.querySelector("#timeline-replay-root");
      const stopStatusCount = stopRoot?.querySelectorAll('output[aria-label="已停止生成"]').length ?? 0;
      const stopAlertCount = stopRoot?.querySelectorAll('[role="alert"]').length ?? 0;
      const stopRetryCount = [...(stopRoot?.querySelectorAll("button") ?? [])]
        .filter((button) => /重试|重新尝试/.test(button.textContent ?? "")).length;
      const stopCancelledCopyCount = (stopRoot?.textContent?.match(/本轮已取消。/g) ?? []).length;

      ctx.state.reportedErrors = 0;
      ctx.state.syncCalls = 0;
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
        historicalReports: ctx.state.reportedErrors,
        historicalSyncs: ctx.state.syncCalls,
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
            text: "BROWSER_PHASE_A_INTERLEAVE_A1BROWSER_PHASE_A_INTERLEAVE_A2",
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
  };
}
