import { EPOCH_BAND, packEpoch, timelineIdentity } from "@openclaude/protocol/browser";
import type { ChatMessage } from "../../src/lib/chat/model";
import { applyServerIncremental, mergeFullServerWins } from "../../src/lib/persist";
import { identityOf, lifecycleOf, projectTimeline } from "../../src/lib/timeline/projectLifecycle";
import {
  getShadowStats,
  lastShadowFor,
  resetShadowStatsForTests,
} from "../../src/lib/timeline/shadowLifecycle";
import { REPLAY_AGENT_ID, REPLAY_SESSION_ID } from "../fixtures/turnReplay";
import type { ReplayDriveContext } from "./replaySocketHarness";
import "./windowGlobals";

export function createLifecycleReplayDrive(ctx: ReplayDriveContext) {
  const { replaySocket } = ctx;
  return {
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
  };
}
