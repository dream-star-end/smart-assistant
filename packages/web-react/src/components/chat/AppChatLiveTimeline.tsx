import { useLayoutEffect, useMemo, type ComponentProps } from "react";
import { isAssistantPrimarySessionId } from "@openclaude/protocol/browser";
import { MessageList, type MessageListArchive } from "../MessageRenderer";
import { SessionTimelineBoundary } from "../SessionTimelineBoundary";
import { Alert } from "../ui";
import type { CardCallbacks } from "./cards";
import { DesktopApprovalSession } from "./desktopApprovalSession";
import { ResponseRatingProvider } from "./ResponseRating";
import { extractLatestTodos } from "./todoExtract";
import { deriveActivePlanStep, type TurnActivityInfo } from "./TurnActivity";
import { useChatLiveActiveMessages, useChatLiveContext } from "../../hooks/chatLiveContext";
import type { UseChatSocket } from "../../hooks/useChatSocket";
import type { ChatMessage, ChatSession } from "../../lib/chat/model";
import { selectTurnActivitySnapshot } from "../../lib/chat/turnLifecycle";

export type AppChatLiveTimelineProps = {
  demo: boolean;
  execution?: Pick<NonNullable<UseChatSocket["execution"]>, "executionEnv" | "sessionId">;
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
  const snap = selectTurnActivitySnapshot(activeSess, {
    messages: wsMessages,
    hasPendingDispatch: Boolean(dispatch),
  });
  if (!snap.active) return null;
  return {
    personalAssistant: isAssistantPrimarySessionId(activeSess.id),
    phase: snap.phase,
    settledAt: snap.settledAt,
    dispatch,
    startedAt: snap.startedAt,
    statusSince: snap.statusSince,
    lastFrameAt: snap.lastFrameAt,
    transport,
    detached: snap.detached,
    progressHint: snap.progressHint,
    hasPlated: snap.hasPlated,
    turnStatus: snap.turnStatus,
    recoveryStatus: snap.recoveryStatus,
    hasVisibleProcess: snap.hasVisibleProcess,
    coldStart: snap.coldStart,
    settledCredits: snap.settledCredits,
    agentName: agentName || "助手",
    leaderStep: teamLeaderActive ? deriveActivePlanStep(extractLatestTodos(wsMessages)) : null,
  };
}

export function AppChatLiveTimeline(props: AppChatLiveTimelineProps) {
  const {
    demo, activeId, teamLeaderActive, agentName,
    dispatchStatus, transport, retryHistory, historyError,
  } = props;
  const liveCtx = useChatLiveContext();
  const live = useChatLiveActiveMessages(
    props.wsMessages,
    props.activeSess,
    props.chatVersion,
    props.transientNotice,
    !demo,
  );
  const wsMessages = live.messages;
  const activeSess = live.session;
  const chatVersion = live.version;
  const transientNotice = live.transientNotice;
  const desktopSession = props.execution?.executionEnv === "desktop" && props.execution.sessionId === activeId
    ? activeId : undefined;

  useLayoutEffect(() => {
    if (chatVersion < 0 || demo || !liveCtx?.onLiveTimelineCommit) return;
    if (props.stickToBottomRef?.current) {
      liveCtx.onLiveTimelineCommit();
    }
  }, [chatVersion, demo, liveCtx, props.stickToBottomRef]);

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
        <DesktopApprovalSession.Provider value={desktopSession}>
          <MessageList
            processDisclosure
            key={activeId}
            messages={wsMessages}
            messageRevision={chatVersion}
            sending={props.wsSending}
            liveTurnUsage={activeSess?._liveTurnUsage}
            turnActivity={turnActivity}
            transientNotice={transientNotice}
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
        </DesktopApprovalSession.Provider>
      </SessionTimelineBoundary>
    </ResponseRatingProvider>
  );
}
