import { createContext, useContext, useSyncExternalStore } from "react";
import type { ChatMessage, ChatSession } from "../lib/chat/model";
import type { TransientNotice } from "../lib/chat/recoveryNotices";
import type { UseChatSocket } from "./useChatSocket";

export type ChatLiveSource = Pick<
  UseChatSocket,
  "subscribeLive" | "getLiveVersion" | "getMessages" | "getSession" | "getTransientNotice"
>;

export type ChatLiveContextValue = {
  source: ChatLiveSource;
  activeId: string | undefined;
  demo: boolean;
  onLiveTimelineCommit?: () => void;
};

export const ChatLiveContext = createContext<ChatLiveContextValue | null>(null);

const NOOP_SUBSCRIBE = () => () => {};

export function useChatLiveContext(): ChatLiveContextValue | null {
  return useContext(ChatLiveContext);
}

/**
 * Subscribe directly to high-frequency ChatSocket frames inside an isolated leaf subtree
 * (e.g. AppChatLiveTimeline, open InspectorPanel, open SwarmBoardDrawer, active PinnedHudStack, QuickAskWindow).
 * Falls back cleanly to `chat.version` when `subscribeLive` is absent (unit tests / fakes).
 */
export function useChatLiveVersion(
  chat: Pick<UseChatSocket, "subscribeLive" | "getLiveVersion"> & { version?: number } | null | undefined,
  enabled = true,
): number {
  const subscribe = enabled && chat?.subscribeLive ? chat.subscribeLive : NOOP_SUBSCRIBE;
  const getSnapshot = () =>
    enabled && chat?.getLiveVersion ? chat.getLiveVersion() : (chat?.version ?? 0);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/**
 * Live-frame subscription scoped to the active session for message-flow subtrees.
 * When rendered outside `ChatLiveContext` (e.g. direct component unit tests), returns fallback props untouched.
 */
export function useChatLiveActiveMessages(
  fallbackMessages: ChatMessage[],
  fallbackSession: ChatSession | undefined,
  fallbackVersion: number,
  fallbackNotice: TransientNotice | null,
  enabled = true,
): {
  messages: ChatMessage[];
  session: ChatSession | undefined;
  version: number;
  transientNotice: TransientNotice | null;
} {
  const live = useContext(ChatLiveContext);
  const canSubscribe = Boolean(enabled && live && !live.demo && live.activeId && live.source.subscribeLive);
  const version = useChatLiveVersion(live?.source, canSubscribe);
  if (!canSubscribe || !live || !live.activeId) {
    return {
      messages: fallbackMessages,
      session: fallbackSession,
      version: fallbackVersion,
      transientNotice: fallbackNotice,
    };
  }
  return {
    messages: live.source.getMessages(live.activeId),
    session: live.source.getSession(live.activeId),
    version,
    transientNotice: live.source.getTransientNotice(live.activeId),
  };
}
