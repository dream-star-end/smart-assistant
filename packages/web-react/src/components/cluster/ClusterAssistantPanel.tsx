import { ChevronDown, ChevronUp, Loader2, Sparkles, Square } from "lucide-react";
import { useEffect, useMemo, useRef } from "react";
import type { ChatMessage, ChatSession } from "../../lib/chat/model";
import type { TransientNotice } from "../../lib/chat/recoveryNotices";
import { snapScrollToBottomOnce } from "../../lib/chat/stickToBottom";
import { MessageList } from "../MessageRenderer";
import type { CardCallbacks } from "../chat/cards";
import type { PermissionRespond } from "../chat/permissionPromptState";
import { ChatInteractionContext, type ChatInteraction } from "../tool/context";
import { StatusPill } from "../ui/StatusPill";

export interface ClusterAssistantPanelProps {
  readonly open: boolean;
  readonly liveEnabled: boolean;
  readonly sessionId: string | null;
  readonly messages: ChatMessage[];
  readonly messageRevision: number;
  readonly sending: boolean;
  readonly preparing: boolean;
  readonly activeToolLabel: string | null;
  readonly latestSummary: string | null;
  readonly showCollapsedPill: boolean;
  readonly error: string | null;
  readonly liveTurnUsage?: ChatSession["_liveTurnUsage"];
  readonly transientNotice?: TransientNotice | null;
  readonly cb: CardCallbacks;
  readonly onRespondPermission: PermissionRespond;
  readonly onSendText?: (text: string) => Promise<boolean>;
  readonly onExpand: () => void;
  readonly onCollapse: () => void;
  readonly onStop: () => void;
}

function CollapsedAssistantStatusPill({
  sending,
  activeToolLabel,
  latestSummary,
  error,
  onExpand,
  onStop,
}: {
  sending: boolean;
  activeToolLabel: string | null;
  latestSummary: string | null;
  error: string | null;
  onExpand: () => void;
  onStop: () => void;
}) {
  const statusKind = sending ? "running" : error ? "failed" : "done";
  const statusText = sending
    ? activeToolLabel
      ? `个人助理 · 正在${activeToolLabel}…`
      : "个人助理正在思考并响应…"
    : error
      ? error
      : (latestSummary ?? "个人助理已完成回复");

  return (
    <div
      data-testid="cluster-assistant-status-pill"
      onPointerDown={(e) => e.stopPropagation()}
      className="pointer-events-auto flex w-[min(640px,calc(100vw-24px))] items-center gap-2 rounded-2xl border border-border-strong bg-surface/94 px-3 py-1.5 shadow-soft backdrop-blur-md"
    >
      <StatusPill status={statusKind} size="sm" decorative />
      <span className="min-w-0 flex-1 truncate text-caption font-medium text-fg">
        {statusText}
      </span>
      <div className="flex shrink-0 items-center gap-1">
        {sending && (
          <button
            type="button"
            data-testid="cluster-assistant-pill-stop-btn"
            aria-label="停止个人助理"
            onClick={onStop}
            className="inline-flex h-6 items-center gap-1 rounded-lg border border-border bg-surface px-2 text-caption font-medium text-fg transition-colors hover:bg-hover"
          >
            <Square className="h-2.5 w-2.5 fill-current" />
            <span>停止</span>
          </button>
        )}
        <button
          type="button"
          data-testid="cluster-assistant-expand-btn"
          aria-label="展开个人助理对话"
          onClick={onExpand}
          className="inline-flex h-6 items-center gap-1 rounded-lg bg-accent-soft px-2 text-caption font-medium text-accent transition-colors hover:bg-accent hover:text-accent-fg"
        >
          <span>展开</span>
          <ChevronUp className="h-3 w-3" />
        </button>
      </div>
    </div>
  );
}

function AssistantPanelHeader({
  sending,
  preparing,
  activeToolLabel,
  onStop,
  onCollapse,
}: {
  sending: boolean;
  preparing: boolean;
  activeToolLabel: string | null;
  onStop: () => void;
  onCollapse: () => void;
}) {
  const headerStatusText = sending
    ? activeToolLabel
      ? `正在${activeToolLabel}…`
      : "思考与执行中…"
    : preparing
      ? "连接主会话中…"
      : "与主会话实时同步";

  return (
    <header className="flex shrink-0 items-center justify-between gap-2 border-b border-border/80 px-3 py-2">
      <div className="flex min-w-0 items-center gap-2">
        <StatusPill status={sending ? "running" : "done"} size="sm" decorative />
        <span className="shrink-0 text-meta font-semibold text-fg">个人助理</span>
        <span className="truncate text-caption text-muted">{headerStatusText}</span>
      </div>
      <div className="flex shrink-0 items-center gap-1">
        {sending && (
          <button
            type="button"
            data-testid="cluster-assistant-panel-stop-btn"
            aria-label="停止个人助理"
            onClick={onStop}
            className="inline-flex h-7 items-center gap-1 rounded-lg border border-border bg-surface px-2 text-caption font-medium text-fg transition-colors hover:bg-hover"
          >
            <Square className="h-2.5 w-2.5 fill-current" />
            <span>停止</span>
          </button>
        )}
        <button
          type="button"
          data-testid="cluster-assistant-collapse-btn"
          aria-label="收起个人助理面板"
          onClick={onCollapse}
          className="inline-flex h-7 items-center gap-1 rounded-lg px-2 text-caption font-medium text-muted transition-colors hover:bg-hover hover:text-fg"
        >
          <span>收起</span>
          <ChevronDown className="h-3.5 w-3.5" />
        </button>
      </div>
    </header>
  );
}

function ExpandedAssistantBody({
  liveEnabled,
  sessionId,
  messages,
  messageRevision,
  sending,
  preparing,
  error,
  liveTurnUsage,
  transientNotice,
  cb,
  onRespondPermission,
  chatInteraction,
}: {
  liveEnabled: boolean;
  sessionId: string | null;
  messages: ChatMessage[];
  messageRevision: number;
  sending: boolean;
  preparing: boolean;
  error: string | null;
  liveTurnUsage?: ChatSession["_liveTurnUsage"];
  transientNotice?: TransientNotice | null;
  cb: CardCallbacks;
  onRespondPermission: PermissionRespond;
  chatInteraction: ChatInteraction;
}) {
  if (error && messages.length === 0) {
    return (
      <div className="p-3">
        <div className="oc-callout oc-callout-danger rounded-xl px-3 py-2 text-caption text-danger">
          {error}
        </div>
      </div>
    );
  }
  if (!liveEnabled) {
    return (
      <div className="flex flex-col items-center justify-center gap-1.5 px-4 py-6 text-center">
        <p className="text-meta font-medium text-fg">当前处于本地快捷指令模式</p>
        <p className="text-caption text-muted">
          输入指令即可直接调整集群；主会话通道连接后将自动切换为个人助理流式对话。
        </p>
      </div>
    );
  }
  if (preparing && messages.length === 0) {
    return (
      <div className="flex items-center justify-center gap-2 px-4 py-6 text-meta text-muted">
        <Loader2 className="h-4 w-4 animate-spin text-accent" />
        <span>正在连接个人助理主会话…</span>
      </div>
    );
  }
  if (messages.length === 0 && !sending) {
    return (
      <div className="flex flex-col items-center justify-center gap-1.5 px-4 py-6 text-center">
        <span aria-hidden="true" className="oc-icon-badge oc-icon-badge-accent size-8 rounded-xl">
          <Sparkles className="h-4 w-4" />
        </span>
        <p className="text-meta font-semibold text-fg">直接告诉个人助理你的编排想法</p>
        <p className="max-w-md text-caption leading-relaxed text-muted">
          可直接规划常驻岗位、建立交接连线、调整职责或排查运行状态，变更会实时同步到画布。
        </p>
      </div>
    );
  }
  return (
    <ChatInteractionContext.Provider value={chatInteraction}>
      <MessageList
        processDisclosure
        key={sessionId ?? "cluster-assistant"}
        messages={messages}
        messageRevision={messageRevision}
        sending={sending}
        liveTurnUsage={liveTurnUsage}
        transientNotice={transientNotice ?? null}
        cb={cb}
        onRespondPermission={onRespondPermission}
        sessionId={sessionId ?? undefined}
      />
    </ChatInteractionContext.Provider>
  );
}

export function ClusterAssistantPanel(props: ClusterAssistantPanelProps) {
  const {
    open, liveEnabled, sessionId, messages, messageRevision, sending, preparing,
    activeToolLabel, latestSummary, showCollapsedPill, error, liveTurnUsage,
    transientNotice, cb, onRespondPermission, onSendText, onExpand, onCollapse, onStop,
  } = props;
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const pinnedToBottomRef = useRef(true);

  const lastMessage = messages[messages.length - 1];
  const scrollSignal = `${sessionId ?? ""}:${messages.length}:${lastMessage?.text?.length ?? 0}:${sending ? 1 : 0}:${messageRevision}`;
  useEffect(() => {
    void scrollSignal;
    const el = scrollRef.current;
    if (!el || !open || !pinnedToBottomRef.current) return;
    snapScrollToBottomOnce(el);
  }, [open, scrollSignal]);

  const chatInteraction = useMemo<ChatInteraction>(
    () =>
      liveEnabled && onSendText
        ? { sendUserText: (text: string) => onSendText(text), busy: sending, sessionId }
        : {},
    [liveEnabled, onSendText, sending, sessionId],
  );

  if (!open) {
    if (!showCollapsedPill) return null;
    return (
      <CollapsedAssistantStatusPill
        sending={sending}
        activeToolLabel={activeToolLabel}
        latestSummary={latestSummary}
        error={error}
        onExpand={onExpand}
        onStop={onStop}
      />
    );
  }

  return (
    <section
      data-testid="cluster-assistant-panel"
      aria-label="个人助理对话"
      onPointerDown={(e) => e.stopPropagation()}
      className="animate-pop pointer-events-auto flex max-h-[min(42dvh,340px)] w-[min(640px,calc(100vw-24px))] flex-col overflow-hidden rounded-2xl border border-border-strong bg-surface/95 shadow-pop backdrop-blur-md"
    >
      <AssistantPanelHeader
        sending={sending}
        preparing={preparing}
        activeToolLabel={activeToolLabel}
        onStop={onStop}
        onCollapse={onCollapse}
      />
      <div
        ref={scrollRef}
        onScroll={(e) => {
          const el = e.currentTarget;
          pinnedToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 36;
        }}
        className="min-h-0 flex-1 select-text overflow-x-hidden overflow-y-auto [&_[data-testid=timeline-short-list]]:space-y-2.5 [&_[data-testid=timeline-short-list]]:px-3 [&_[data-testid=timeline-short-list]]:py-2.5 [&_[data-testid=timeline-footer]]:pb-2 [&_[data-testid=timeline-footer]]:pt-1 [&_[data-testid=pending-permission-dock]]:px-3"
      >
        <ExpandedAssistantBody
          liveEnabled={liveEnabled}
          sessionId={sessionId}
          messages={messages}
          messageRevision={messageRevision}
          sending={sending}
          preparing={preparing}
          error={error}
          liveTurnUsage={liveTurnUsage}
          transientNotice={transientNotice}
          cb={cb}
          onRespondPermission={onRespondPermission}
          chatInteraction={chatInteraction}
        />
      </div>
    </section>
  );
}
