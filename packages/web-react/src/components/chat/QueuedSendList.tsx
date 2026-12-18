/**
 * 还没开始发送的用户消息。钉在输入框上方，不进对话流。
 * 每条右侧是三个图标：修改（收回输入框）、删除（不发了）、立即发送（停掉当前这轮先发它）。
 * 当当前会话存在活跃蜂群时：
 *   1. 提供一键「投递至当前蜂群」，直接写入蜂群讨论板纠偏而不必中断或等下一轮；
 *   2. 点击「立即发送」（会 abort 整轮蜂群）前弹出轻量二次确认，防止误杀整场多成员协作。
 */
import { ArrowUp, Clock3, Paperclip, PencilLine, Send, ShieldAlert, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import type { ChatMessage } from "../../lib/chat/model";
import { canSteerQueuedMessageToSwarm } from "../../lib/chat/socket/pureHelpers";
import { cn } from "../../lib/utils";
import { Button, IconButton, Spinner } from "../ui";

function QueuedSendConfirmBar({
  canSteer,
  isSteering,
  onSteer,
  onCancel,
  onConfirmSendNow,
}: {
  canSteer: boolean;
  isSteering: boolean;
  onSteer: () => void;
  onCancel: () => void;
  onConfirmSendNow: () => void;
}) {
  return (
    <div
      data-testid="queued-send-swarm-confirm"
      className="mr-1 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-warning/30 bg-warning-soft/55 px-2.5 py-1.5 text-caption"
    >
      <span className="inline-flex items-center gap-1.5 font-medium text-warning">
        <ShieldAlert size={13} aria-hidden className="shrink-0" />
        <span>立即发送将中止当前整场蜂群协作，确认继续？</span>
      </span>
      <div className="flex shrink-0 items-center gap-1">
        {canSteer && (
          <Button
            type="button"
            size="sm"
            variant="secondary"
            disabled={isSteering}
            data-testid="queued-send-swarm-redirect-btn"
            onClick={onSteer}
            className="min-h-9 sm:min-h-7"
          >
            改投至当前蜂群
          </Button>
        )}
        <Button type="button" size="sm" variant="ghost" onClick={onCancel} className="min-h-9 sm:min-h-7">
          取消
        </Button>
        <Button
          type="button"
          size="sm"
          variant="danger"
          disabled={isSteering}
          data-testid="queued-send-swarm-confirm-btn"
          onClick={onConfirmSendNow}
          className="min-h-9 sm:min-h-7"
        >
          中止蜂群并立即发送
        </Button>
      </div>
    </div>
  );
}

type QueuedSendRowProps = {
  message: ChatMessage;
  index: number;
  showOrder: boolean;
  swarmActive: boolean;
  canSteer: boolean;
  isSteering: boolean;
  isConfirming: boolean;
  onEdit: (message: ChatMessage) => void;
  onDelete?: (message: ChatMessage) => void;
  onSendNow: (message: ChatMessage) => void;
  onToggleConfirm: () => void;
  onClearConfirm: () => void;
  onSteer: () => void;
};

function QueuedSendRow({
  message, index, showOrder, swarmActive, canSteer, isSteering, isConfirming,
  onEdit, onDelete, onSendNow, onToggleConfirm, onClearConfirm, onSteer,
}: QueuedSendRowProps) {
  const text = (message.text || "").trim();
  const visibleMedia = (message._media ?? []).filter((m) => !m.hidden);
  const firstImage = visibleMedia.find((m) => m.kind === "image" && (m.localSrc || m.url));
  const imageSrc = firstImage?.localSrc || firstImage?.url;
  const mediaLabel =
    visibleMedia.length === 1
      ? visibleMedia[0]?.filename || (visibleMedia[0]?.kind === "image" ? "图片" : "1 个附件")
      : `${visibleMedia.length} 个附件`;

  return (
    <li className="flex flex-col gap-1.5 rounded-xl px-2.5 py-1.5 transition-colors hover:bg-hover/70" data-testid="queued-send-row">
      <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 sm:flex-nowrap">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          {showOrder && (
            <span
              data-testid="queued-send-order"
              aria-hidden="true"
              className="inline-flex size-5 shrink-0 items-center justify-center rounded-full border border-border/70 bg-bg/85 text-micro font-semibold tabular-nums text-muted"
            >
              {index + 1}
            </span>
          )}
          {text ? (
            <p className="min-w-0 flex-1 truncate text-left text-body text-fg" title={text}>
              {text}
            </p>
          ) : visibleMedia.length === 0 ? (
            <p className="min-w-0 flex-1 truncate text-left text-body text-faint">（无文字）</p>
          ) : null}
          {visibleMedia.length > 0 && (
            <span
              data-testid="queued-send-media-chip"
              title={mediaLabel}
              className="inline-flex max-w-[150px] shrink-0 items-center gap-1.5 rounded-full border border-border/70 bg-bg/80 px-2 py-0.5 text-caption font-medium text-muted"
            >
              {imageSrc ? (
                <img
                  src={imageSrc}
                  alt={firstImage?.filename || "图片附件"}
                  className="size-4 shrink-0 rounded-sm object-cover"
                />
              ) : (
                <Paperclip size={11} strokeWidth={1.75} aria-hidden className="shrink-0 text-muted" />
              )}
              <span className="truncate">{mediaLabel}</span>
            </span>
          )}
        </div>
        <div className="ml-auto flex shrink-0 items-center gap-1">
          {canSteer && (
            <Button
              type="button" size="sm" variant="secondary" disabled={isSteering}
              data-testid="queued-steer-to-swarm-btn" aria-label="投递至当前蜂群"
              title="转发到当前蜂群讨论板（@coordinator），无需中断整场蜂群" onClick={onSteer}
              className="oc-spring-press mr-0.5 h-7 gap-1 rounded-full border-accent/25 bg-accent-soft/80 px-2.5 text-caption font-medium text-accent hover:bg-accent-soft [@media(hover:none)]:min-h-11"
            >
              {isSteering ? <Spinner size={11} /> : <Send size={11} aria-hidden />}
              <span>投递至当前蜂群</span>
            </Button>
          )}
          <IconButton
            aria-label="修改"
            title="收回输入框修改"
            variant="muted"
            size="sm"
            disabled={isSteering}
            className="oc-btn-tactile [@media(hover:none)]:size-11"
            onClick={() => onEdit(message)}
          >
            <PencilLine size={15} strokeWidth={1.75} />
          </IconButton>
          {onDelete && (
            <IconButton
              aria-label="删除"
              title="从待发送队列移除"
              variant="muted"
              size="sm"
              disabled={isSteering}
              className="oc-btn-tactile hover:bg-danger-soft hover:text-danger [@media(hover:none)]:size-11"
              onClick={() => onDelete(message)}
            >
              <Trash2 size={15} strokeWidth={1.75} />
            </IconButton>
          )}
          {!message._queueRestoreOnly && <button
            type="button"
            aria-label="立即发送"
            title={swarmActive ? "中止当前蜂群并立即发送" : "停止当前回合并立即发送"}
            disabled={isSteering}
            onClick={() => (swarmActive ? onToggleConfirm() : onSendNow(message))}
            className={cn(
              "oc-btn-tactile oc-spring-press ml-0.5 inline-flex h-7 shrink-0 items-center gap-1 rounded-full border border-border-strong/70 bg-surface px-2.5 text-caption font-medium text-fg shadow-soft transition-colors hover:border-primary/40 hover:bg-primary hover:text-primary-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-surface disabled:pointer-events-none disabled:opacity-50 [@media(hover:none)]:min-h-11 [@media(hover:none)]:px-3",
            )}
          >
            <ArrowUp size={13} strokeWidth={2.2} aria-hidden />
            <span>立即发</span>
          </button>}
        </div>
      </div>
      {message._queueRestoreOnly && (
        <output className="text-caption text-muted">
          发送记录不完整，未自动重发。请先核对会话，再点修改取回文字；附件需重新添加。
        </output>
      )}
      {isConfirming && !message._queueRestoreOnly && (
        <QueuedSendConfirmBar
          canSteer={canSteer} isSteering={isSteering} onSteer={onSteer} onCancel={onClearConfirm}
          onConfirmSendNow={() => { onClearConfirm(); onSendNow(message); }}
        />
      )}
    </li>
  );
}

export function QueuedSendList({
  messages,
  paused = false,
  onEdit,
  onDelete,
  onSendNow,
  swarmActive = false,
  onSteerToSwarm,
}: {
  messages: ChatMessage[];
  paused?: boolean;
  onEdit: (message: ChatMessage) => void;
  onDelete?: (message: ChatMessage) => void;
  onSendNow: (message: ChatMessage) => void;
  swarmActive?: boolean;
  onSteerToSwarm?: (message: ChatMessage) => void | Promise<void>;
}) {
  const [confirmSendNowId, setConfirmSendNowId] = useState<string | null>(null);
  const [steeringId, setSteeringId] = useState<string | null>(null);

  useEffect(() => {
    if (!swarmActive && confirmSendNowId !== null) setConfirmSendNowId(null);
  }, [swarmActive, confirmSendNowId]);

  useEffect(() => {
    if (confirmSendNowId && !messages.some((m) => m.id === confirmSendNowId)) setConfirmSendNowId(null);
  }, [messages, confirmSendNowId]);

  if (messages.length === 0) return null;
  const draftsOnly = messages.every(message => message._queueRestoreOnly);
  const note = draftsOnly ? "已保留草稿，请核对"
    : paused ? "已暂停，不会自动发出"
    : swarmActive ? "可一键投递至当前蜂群讨论板，或待本轮结束后自动发出（另行计费）"
    : "本轮结束后自动发出，另行计费";

  const handleSteer = async (message: ChatMessage) => {
    if (!onSteerToSwarm || steeringId === message.id) return;
    setSteeringId(message.id);
    try {
      await onSteerToSwarm(message);
      setConfirmSendNowId((prev) => (prev === message.id ? null : prev));
    } finally {
      setSteeringId((prev) => (prev === message.id ? null : prev));
    }
  };

  return (
    <div className="mx-auto mb-2 w-full max-w-3xl px-4" data-testid="queued-send-list">
      <div className="oc-surface-glass overflow-hidden rounded-2xl border border-border/70 shadow-soft">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 border-b border-border/60 px-3.5 py-2 text-caption">
          <span className="inline-flex items-center gap-2 font-medium text-muted">
            <span className="oc-icon-badge oc-icon-badge-accent flex size-5 shrink-0 items-center justify-center rounded-sm">
              <Clock3 size={11} strokeWidth={1.75} aria-hidden="true" />
            </span>
            <span className="tabular-nums">待发送 {messages.length}</span>
          </span>
          <span className="text-faint" data-testid="queued-send-billing-note">
            {note}
          </span>
        </div>
        <ul className="flex max-h-[min(15rem,34dvh)] flex-col gap-0.5 overflow-y-auto p-1.5">
          {messages.map((message, index) => (
            <QueuedSendRow
              key={message.id}
              message={message}
              index={index}
              showOrder={messages.length > 1}
              swarmActive={swarmActive}
              canSteer={Boolean(!message._queueRestoreOnly && swarmActive && onSteerToSwarm && canSteerQueuedMessageToSwarm(message))}
              isSteering={steeringId === message.id || Boolean(message._steerClaimed)}
              isConfirming={swarmActive && confirmSendNowId === message.id}
              onEdit={onEdit}
              onDelete={onDelete}
              onSendNow={onSendNow}
              onToggleConfirm={() => setConfirmSendNowId((prev) => (prev === message.id ? null : message.id))}
              onClearConfirm={() => setConfirmSendNowId(null)}
              onSteer={() => void handleSteer(message)}
            />
          ))}
        </ul>
      </div>
    </div>
  );
}
