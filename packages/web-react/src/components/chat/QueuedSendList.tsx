/**
 * 还没开始发送的用户消息。钉在输入框上方，不进对话流。
 * 每条右侧是三个图标：修改（收回输入框）、删除（不发了）、立即发送（停掉当前这轮先发它）。
 * 当当前会话存在活跃蜂群时：
 *   1. 提供一键「投递至当前蜂群」，直接写入蜂群讨论板纠偏而不必中断或等下一轮；
 *   2. 点击「立即发送」（会 abort 整轮蜂群）前弹出轻量二次确认，防止误杀整场多成员协作。
 */
import { ArrowUp, Clock3, PencilLine, Send, ShieldAlert, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import type { ChatMessage } from "../../lib/chat/model";
import { canSteerQueuedMessageToSwarm } from "../../lib/chat/socket/pureHelpers";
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
  message, swarmActive, canSteer, isSteering, isConfirming,
  onEdit, onDelete, onSendNow, onToggleConfirm, onClearConfirm, onSteer,
}: QueuedSendRowProps) {
  const text = (message.text || "").trim();
  return (
    <li className="flex flex-col gap-1.5 rounded-xl py-1 pl-2.5 pr-1 transition-colors hover:bg-hover/70" data-testid="queued-send-row">
      <div className="flex items-center gap-1.5">
        <p className="min-w-0 flex-1 truncate text-left text-body text-fg" title={text || undefined}>
          {text || <span className="text-faint">（无文字）</span>}
        </p>
        <div className="flex shrink-0 items-center gap-0.5">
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
          <IconButton aria-label="修改" title="修改" variant="muted" size="sm" disabled={isSteering} className="oc-btn-tactile" onClick={() => onEdit(message)}>
            <PencilLine size={15} strokeWidth={1.75} />
          </IconButton>
          {onDelete && (
            <IconButton aria-label="删除" title="删除" variant="muted" size="sm" disabled={isSteering} className="oc-btn-tactile hover:bg-danger-soft hover:text-danger" onClick={() => onDelete(message)}>
              <Trash2 size={15} strokeWidth={1.75} />
            </IconButton>
          )}
          <IconButton aria-label="立即发送" title="立即发送" variant="subtle" size="sm" disabled={isSteering} className="oc-btn-tactile oc-btn-secondary-craft ml-0.5" onClick={() => (swarmActive ? onToggleConfirm() : onSendNow(message))}>
            <ArrowUp size={15} strokeWidth={2.2} />
          </IconButton>
        </div>
      </div>
      {isConfirming && (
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
  onEdit,
  onDelete,
  onSendNow,
  swarmActive = false,
  onSteerToSwarm,
}: {
  messages: ChatMessage[];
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
      <div className="oc-surface-glass overflow-hidden rounded-2xl shadow-soft">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 border-b border-border/60 px-3.5 py-2 text-caption">
          <span className="inline-flex items-center gap-2 font-medium text-muted">
            <span className="oc-icon-badge oc-icon-badge-accent flex size-5 shrink-0 items-center justify-center rounded-sm">
              <Clock3 size={11} strokeWidth={1.75} aria-hidden="true" />
            </span>
            <span className="tabular-nums">待发送 {messages.length}</span>
          </span>
          <span className="text-faint" data-testid="queued-send-billing-note">
            {swarmActive
              ? "可一键投递至当前蜂群讨论板，或待本轮结束后自动发出（另行计费）"
              : "本轮结束后自动发出，另行计费"}
          </span>
        </div>
        <ul className="flex max-h-[min(15rem,34dvh)] flex-col gap-0.5 overflow-y-auto p-1.5">
          {messages.map((message) => (
            <QueuedSendRow
              key={message.id}
              message={message}
              swarmActive={swarmActive}
              canSteer={Boolean(swarmActive && onSteerToSwarm && canSteerQueuedMessageToSwarm(message))}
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
