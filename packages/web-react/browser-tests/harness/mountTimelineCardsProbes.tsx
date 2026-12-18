import { StrictMode, useLayoutEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { MessageList, MessageRenderer } from "../../src/components/MessageRenderer";
import { ToolCard } from "../../src/components/ToolCard";
import { TeamPanel } from "../../src/components/chat/TeamPanel";
import {
  manualTaskContinuationSource,
  taskContinuationPrompt,
} from "../../src/lib/chat/manualTaskContinuation";
import type { ChatMessage } from "../../src/lib/chat/model";
import { exactUserReplayPayload } from "../../src/lib/chat/socket";
import { ToolCardPolishProbe } from "../tool-card-polish-probe";
import "./windowGlobals";

export function mountTimelineCardsProbes(): void {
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
}
