import { useMemo, type ComponentProps } from "react";
import { MessageList, type MessageListArchive } from "../MessageRenderer";
import { SessionTimelineBoundary } from "../SessionTimelineBoundary";
import { Alert } from "../ui";
import type { CardCallbacks } from "./cards";
import { ResponseRatingProvider } from "./ResponseRating";
import { extractLatestTodos } from "./todoExtract";
import { deriveActivePlanStep, type TurnActivityInfo } from "./TurnActivity";
import type { UseChatSocket } from "../../hooks/useChatSocket";
import { type ChatMessage, type ChatSession, isTurnDetached } from "../../lib/chat/model";
import { isPlatedAssistantMessage } from "../../lib/chat/pure";
import { activeTurnStatus } from "../../lib/chat/retryStatus";

export type AppChatLiveTimelineProps = {
  demo: boolean;
  activeId: string | undefined;
  activeSess: ChatSession | undefined;
  teamLeaderActive: boolean;
  agentName: string;
  chatVersion: number;
  dispatchStatus: UseChatSocket["dispatchStatus"];
  transport: UseChatSocket["status"]["cls"];
  ratingCtx: ComponentProps<typeof ResponseRatingProvider>["value"];
  cachedHistoryBannerVisible: boolean;
  historyError: { message: string; token: number } | null;
  historyLoading: boolean;
  retryHistory: (id: string) => void;
  wsMessages: ChatMessage[];
  wsSending: boolean;
  transientNotice: import("../../lib/chat/recoveryNotices").TransientNotice | null;
  messageListArchive: MessageListArchive | undefined;
  cardCallbacks: CardCallbacks;
  onRespondPermission: ComponentProps<typeof MessageList>["onRespondPermission"];
  chatScrollParent: HTMLDivElement | null;
  stickToBottomRef: ComponentProps<typeof MessageList>["followBottomRef"];
  messageListFind: { onClose: () => void } | undefined;
};

function deriveTurnActivity(input: {
  demo: boolean;
  activeSess: ChatSession | undefined;
  teamLeaderActive: boolean;
  agentName: string;
  wsMessages: ChatMessage[];
  chatVersion: number;
  dispatchStatus: UseChatSocket["dispatchStatus"];
  transport: UseChatSocket["status"]["cls"];
}): TurnActivityInfo | null {
  const { demo, activeSess, teamLeaderActive, agentName, wsMessages, chatVersion, dispatchStatus, transport } = input;
  void chatVersion;
  if (demo || !activeSess) return null;
  const dispatch = dispatchStatus(activeSess.id);
  if (!activeSess._sendingInFlight && !dispatch) return null;
  const activeClientId = activeSess._activeClientMessageId;
  const hasPlated = wsMessages.some(
    (m) => !m.cronPush && isPlatedAssistantMessage(m) && (!activeClientId || m._clientMessageId === activeClientId),
  );
  const hasVisibleProcess =
    activeSess._liveUnitsPackApplied === true ||
    wsMessages.some(
      (m) =>
        m._liveUnit === true ||
        m.role === "thinking" ||
        m.role === "tool" ||
        m.role === "agent-group" ||
        m.role === "plan",
    );
  return {
    dispatch,
    startedAt: activeSess._turnStartedAt ?? null,
    statusSince: activeSess._turnStatusSince,
    lastFrameAt: activeSess._lastFrameAt,
    transport,
    detached: isTurnDetached(activeSess),
    progressHint: activeSess._turnProgressHint,
    hasPlated,
    turnStatus: activeTurnStatus(activeSess),
    recoveryStatus: activeSess._recoveryStatus ?? null,
    hasVisibleProcess,
    coldStart: !!activeSess._isFirstTurnAfterReady,
    settledCredits:
      activeSess._sendingInFlight && activeSess._turnCredits?.clientMessageId === activeClientId
        ? activeSess._turnCredits?.settled
        : undefined,
    agentName: agentName || "助手",
    leaderStep: teamLeaderActive ? deriveActivePlanStep(extractLatestTodos(wsMessages)) : null,
  };
}

export function AppChatLiveTimeline(props: AppChatLiveTimelineProps) {
  const {
    demo, activeId, activeSess, teamLeaderActive, agentName, wsMessages,
    chatVersion, dispatchStatus, transport, retryHistory, historyError,
  } = props;
  const turnActivity = useMemo(
    () =>
      deriveTurnActivity({
        demo, activeSess, teamLeaderActive, agentName, wsMessages,
        chatVersion, dispatchStatus, transport,
      }),
    [demo, activeSess, teamLeaderActive, agentName, wsMessages, chatVersion, dispatchStatus, transport],
  );

  return (
    <ResponseRatingProvider value={props.ratingCtx}>
      <SessionTimelineBoundary
        resetKey={activeId ?? "none"}
        onRetry={activeId ? () => retryHistory(activeId) : undefined}
      >
        {props.cachedHistoryBannerVisible && historyError && wsMessages.length > 0 && (
          <div className="mx-auto mb-2 max-w-3xl px-5 pt-4" data-testid="session-history-error-banner">
            <Alert
              tone="warning"
              title="历史记录暂未同步"
              action={
                <button
                  type="button"
                  className="rounded-full bg-hover px-3 py-1.5 text-caption text-fg [@media(hover:none)]:min-h-11"
                  onClick={() => activeId && retryHistory(activeId)}
                >
                  重试
                </button>
              }
            >
              {historyError.message || "当前展示本地记录，稍后可重试同步。"}
            </Alert>
          </div>
        )}
        <MessageList
          processDisclosure
          key={activeId}
          messages={wsMessages}
          sending={props.wsSending}
          liveTurnUsage={activeSess?._liveTurnUsage}
          turnActivity={turnActivity}
          transientNotice={props.transientNotice}
          historyLoading={props.historyLoading}
          archive={props.messageListArchive}
          cb={props.cardCallbacks}
          onRespondPermission={props.onRespondPermission}
          scrollParent={props.chatScrollParent}
          historyGeneration={`${activeId ?? "none"}::${activeSess?._timelineGeneration ?? "legacy"}`}
          sessionId={activeId}
          followBottomRef={props.stickToBottomRef}
          find={props.messageListFind}
        />
      </SessionTimelineBoundary>
    </ResponseRatingProvider>
  );
}
