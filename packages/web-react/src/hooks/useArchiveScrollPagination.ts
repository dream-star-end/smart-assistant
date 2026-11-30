import { useCallback, useEffect, useRef, useState } from "react";
import type { MessageListArchive } from "../components/MessageRenderer";
import type { VisibleVirtualRowAnchor } from "../components/chat/archivePaging";
import type { ChatSession } from "../lib/chat/model";
import type { Message } from "../lib/types";
import { useChatScroll } from "./useChatScroll";
import type { UseChatSocket } from "./useChatSocket";

const CACHED_HISTORY_RETRY_DELAYS_MS = [2_000, 5_000] as const;

type ArchiveAnchorState = {
  token: number;
  capturedScrollTop: number;
  timelineGeneration: number | undefined;
  row: VisibleVirtualRowAnchor | null;
  ready: boolean;
  cancelled: boolean;
  restoring: boolean;
  settle: () => void;
};

function useCachedHistoryRetry(input: {
  demo: boolean;
  activeId: string | undefined;
  historyError: { message: string; token: number } | null;
  historySettled: boolean;
  hasCachedWsMessages: boolean;
  browserOnline: boolean;
  retryHistory: (id: string) => void;
}) {
  const {
    demo,
    activeId,
    historyError,
    historySettled,
    hasCachedWsMessages,
    browserOnline,
    retryHistory,
  } = input;
  const failRef = useRef<{ sessionId: string; lastToken: number; count: number }>({
    sessionId: "",
    lastToken: -1,
    count: 0,
  });
  const [cachedHistoryBannerVisible, setCachedHistoryBannerVisible] = useState(false);

  useEffect(() => {
    const id = activeId ?? "";
    if (failRef.current.sessionId !== id) {
      failRef.current = { sessionId: id, lastToken: -1, count: 0 };
      setCachedHistoryBannerVisible(false);
    }
    if (demo || !activeId || !historyError || !hasCachedWsMessages) {
      if (!historyError && historySettled) {
        failRef.current = { sessionId: id, lastToken: -1, count: 0 };
        setCachedHistoryBannerVisible(false);
      }
      return;
    }
    const state = failRef.current;
    if (state.lastToken !== historyError.token) {
      state.lastToken = historyError.token;
      state.count += 1;
    }
    const delayMs = CACHED_HISTORY_RETRY_DELAYS_MS[state.count - 1];
    if (delayMs === undefined) {
      setCachedHistoryBannerVisible(true);
      return;
    }
    if (!browserOnline) return;
    const timer = window.setTimeout(() => retryHistory(activeId), delayMs);
    return () => window.clearTimeout(timer);
  }, [demo, activeId, historyError, historySettled, hasCachedWsMessages, browserOnline, retryHistory]);

  return cachedHistoryBannerVisible;
}

export function useArchiveScrollPagination(input: {
  activeId: string | undefined;
  activeSess: ChatSession | undefined;
  chat: UseChatSocket;
  demo: boolean;
  inWorkspace: boolean;
  messages: Message[];
  sending: boolean;
  sockRef: React.RefObject<UseChatSocket | null>;
  streamText: string;
  wsSending: boolean;
  hasCachedWsMessages: boolean;
  historyError: { message: string; token: number } | null;
  historySettled: boolean;
  retryHistory: (id: string) => void;
}) {
  const {
    activeId,
    activeSess,
    chat,
    demo,
    inWorkspace,
    messages,
    sending,
    sockRef,
    streamText,
    wsSending,
    hasCachedWsMessages,
    historyError,
    historySettled,
    retryHistory,
  } = input;
  const [archiveLoading, setArchiveLoading] = useState(false);
  const [archiveError, setArchiveError] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const [chatScrollParent, setChatScrollParent] = useState<HTMLDivElement | null>(null);
  const bindChatScroll = useCallback((node: HTMLDivElement | null) => {
    scrollRef.current = node;
    setChatScrollParent((current) => (current === node ? current : node));
  }, []);
  const archiveScrollAnchorRef = useRef<ArchiveAnchorState | null>(null);
  const archiveRequestTokenRef = useRef(0);
  const settleArchiveAnchor = useCallback((token?: number) => {
    const anchor = archiveScrollAnchorRef.current;
    if (!anchor || (token !== undefined && anchor.token !== token)) return;
    archiveScrollAnchorRef.current = null;
    anchor.settle();
  }, []);

  const cachedHistoryBannerVisible = useCachedHistoryRetry({
    demo,
    activeId,
    historyError,
    historySettled,
    hasCachedWsMessages,
    browserOnline: chat.browserOnline,
    retryHistory,
  });

  const scroll = useChatScroll({
    activeId, archiveLoading, archiveRequestTokenRef, archiveScrollAnchorRef, chat,
    chatScrollParent, demo, inWorkspace, messages, scrollRef, sending, setArchiveError,
    setArchiveLoading, settleArchiveAnchor, sockRef, streamText, wsSending,
  });

  const messageListArchive: MessageListArchive | undefined =
    !demo && activeId
      ? {
          hasMore: activeSess?._timelineHasMore === true,
          loading: archiveLoading,
          error: archiveError,
          onLoadOlder: scroll.onLoadOlderHistory,
          liveHasMoreBefore: activeSess?._liveUnitsHasMoreBefore === true,
          liveUnitsCursor: activeSess?._liveUnitsBeforeCursor ?? null,
          onLoadOlderLiveUnits: () => chat.loadOlderLiveUnits(activeId),
        }
      : undefined;

  return {
    ...scroll,
    bindChatScroll,
    chatScrollParent,
    messageListArchive,
    cachedHistoryBannerVisible,
  };
}
