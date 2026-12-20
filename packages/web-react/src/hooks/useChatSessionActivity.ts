import { useCallback, useMemo, useSyncExternalStore } from "react";
import type { MessageReplyQuote } from "@openclaude/protocol/messageReplyTypes";
import type { ChatMessage, ChatSession } from "../lib/chat/model";
import { deriveConnBanner } from "../lib/chat/pure";
import {
  deriveSessionNeedsYou,
  deriveSessionNeedsYouFromPreview,
  getTicketApprovalPendingVersion,
  subscribeTicketApprovalPending,
} from "../lib/sessionStatus";
import type { Message, Session } from "../lib/types";
import type { UseChatSocket } from "./useChatSocket";
import { useDelayedConnBanner } from "./useDelayedConnBanner";

export function useAppDerivedChatState(input: {
  demo: boolean;
  activeId: string | undefined;
  activeSess: ChatSession | undefined;
  chat: UseChatSocket;
  gated: boolean;
  wsMessages: ChatMessage[];
  findOpen: boolean;
  setFindOpen: React.Dispatch<React.SetStateAction<boolean>>;
  messageReplyTarget: { sessionId: string; quote: MessageReplyQuote } | null;
  messages: Message[];
  busy: boolean;
  wsSending: boolean;
}) {
  const {
    demo,
    activeId,
    chat,
    gated,
    wsMessages,
    findOpen,
    setFindOpen,
    messageReplyTarget,
    messages,
    busy,
    wsSending,
  } = input;

  const transientNotice = !demo && activeId ? chat.getTransientNotice(activeId) : null;
  const environmentPrepVisible = !demo && !gated && chat.provisioning;
  const rawConnBanner =
    demo || (environmentPrepVisible && chat.browserOnline)
      ? null
      : deriveConnBanner({
          cls: chat.status.cls,
          label: chat.status.label,
          browserOnline: chat.browserOnline,
          provisioning: chat.provisioning,
          activeSessionId: activeId,
          restoreBannerSessionIds: chat.restoreBannerSessionIds,
          transportPendingSessionIds: chat.transportPendingSessionIds,
        });
  const connBanner = useDelayedConnBanner(rawConnBanner);
  const canRetryConnect =
    connBanner?.tone === "warning" &&
    chat.browserOnline &&
    (typeof navigator === "undefined" || navigator.onLine !== false);

  const composerReplyTo =
    messageReplyTarget && messageReplyTarget.sessionId === activeId
      ? messageReplyTarget.quote
      : null;

  const msgCount = wsMessages.length;
  const metaVersion = chat.metaVersion;
  const { timelineMessages, queuedOutgoing, hasToolTimelineMessage } = useMemo(() => {
    void msgCount;
    void metaVersion;
    const timelineMessages: ChatMessage[] = [];
    const queuedOutgoing: ChatMessage[] = [];
    let hasToolTimelineMessage = false;
    for (const message of wsMessages) {
      const role = message.role;
      if (role === "user" && message.status === "queued") {
        queuedOutgoing.push(message);
      } else {
        timelineMessages.push(message);
        if (role === "tool") hasToolTimelineMessage = true;
      }
    }
    return { timelineMessages, queuedOutgoing, hasToolTimelineMessage };
  }, [wsMessages, msgCount, metaVersion]);
  const messageListFind = useMemo(
    () => (findOpen ? { onClose: () => setFindOpen(false) } : undefined),
    [findOpen, setFindOpen],
  );
  const showEmpty = demo
    ? messages.length === 0 && !busy
    : wsMessages.length === 0 && !wsSending;

  return {
    transientNotice,
    connBanner,
    canRetryConnect,
    composerReplyTo,
    timelineMessages,
    queuedOutgoing,
    hasToolTimelineMessage,
    messageListFind,
    showEmpty,
  };
}

export function useSessionNeedsYou(input: {
  demo: boolean;
  chat: Pick<UseChatSocket, "getSession" | "version" | "metaVersion">;
  sessions: Session[];
}) {
  const { demo, chat, sessions } = input;
  // Sidebar counts and notifications ask once per session per update. Index the
  // list, not the answer: live state and preview contents must stay current.
  const previewById = useMemo(() => {
    const byId = new Map<string, Session>();
    if (!demo) {
      for (const session of sessions) {
        const id = session.id;
        if (!byId.has(id)) byId.set(id, session); // Same first match as find().
      }
    }
    return byId;
  }, [demo, sessions]);
  const ticketApprovalVersion = useSyncExternalStore(
    subscribeTicketApprovalPending,
    getTicketApprovalPendingVersion,
    getTicketApprovalPendingVersion,
  );
  return useCallback(
    (id: string) => {
      void (chat.metaVersion ?? chat.version);
      void ticketApprovalVersion;
      if (demo) return null;
      const liveSess = chat.getSession(id);
      const fromLive = deriveSessionNeedsYou(liveSess);
      if (fromLive) return fromLive;
      if (!liveSess || liveSess.messages.length === 0) {
        return deriveSessionNeedsYouFromPreview(previewById.get(id));
      }
      return null;
    },
    [demo, chat, previewById, ticketApprovalVersion],
  );
}
