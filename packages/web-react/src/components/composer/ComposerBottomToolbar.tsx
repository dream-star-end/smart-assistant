import { ArrowUp, Loader2, Mic, Square, X } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import type { VoiceState } from "../../hooks/useVoiceInput";
import { PRODUCT_CAPABILITIES } from "../../lib/productCapabilities";
import { cn } from "../../lib/utils";
import { VOICE_CANCEL_EVENT } from "./voiceEvents";
import { IconButton } from "../ui";
import type { ComposerAttachmentsState } from "./useComposerAttachments";
import type { ComposerPredictionState } from "./useComposerSlashAndPrefill";

/** 使用实际命中盒，避免外扩的伪元素侵入相邻按钮。 */
const COMPOSER_ACTION_CLASS = "oc-mobile-target relative [@media(hover:none)]:size-11";

export const CIRCLE_TOOL_BTN_CLASS = cn(
  "oc-btn-tactile oc-spring-press inline-flex size-8 shrink-0 items-center justify-center rounded-full border border-border bg-surface text-muted outline-none hover:border-border-strong hover:bg-hover hover:text-fg active:bg-active focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-surface disabled:pointer-events-none disabled:opacity-50 [&_svg]:shrink-0",
  COMPOSER_ACTION_CLASS,
);

function formatRecordingDuration(totalSeconds: number): string {
  const mins = Math.floor(totalSeconds / 60);
  const secs = totalSeconds % 60;
  return `${mins}:${secs.toString().padStart(2, "0")}`;
}

function VoiceRecordingInlineControls({ onCancel }: { onCancel: () => void }) {
  const [elapsedSec, setElapsedSec] = useState(0);

  useEffect(() => {
    const startMs = Date.now();
    const timer = window.setInterval(() => {
      setElapsedSec(Math.max(0, Math.floor((Date.now() - startMs) / 1000)));
    }, 500);
    return () => window.clearInterval(timer);
  }, []);

  return (
    <div
      data-testid="composer-voice-recording-controls"
      className="inline-flex h-8 shrink-0 items-center gap-1 rounded-full border border-border-strong bg-surface pl-2.5 pr-1 text-xs font-medium text-danger [@media(hover:none)]:h-11"
    >
      <Mic size={12} aria-hidden className="animate-pulse text-danger" />
      <span data-testid="composer-voice-timer" className="tabular-nums">
        {formatRecordingDuration(elapsedSec)}
      </span>
      <button
        type="button"
        data-testid="composer-voice-cancel-btn"
        aria-label="取消录音"
        title="取消并丢弃本次录音"
        onClick={onCancel}
        className="oc-btn-tactile oc-spring-press relative inline-flex size-7 items-center justify-center rounded-full text-danger/80 outline-none transition-colors hover:bg-danger/15 hover:text-danger focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:size-9 [@media(hover:none)]:before:absolute [@media(hover:none)]:before:-inset-1 [@media(hover:none)]:before:content-['']"
      >
        <X size={13} strokeWidth={2} aria-hidden />
      </button>
    </div>
  );
}

function resolvePrimaryButtonTitle(
  limitMsg: string | null, attachFailed: boolean, attachFailTitle: string, uploading: boolean,
  showRunningSend: boolean, showPrimaryStop: boolean,
): string | undefined {
  if (limitMsg) return limitMsg;
  if (attachFailed) return attachFailTitle;
  if (uploading) return "附件上传中";
  if (showRunningSend) return "加入待发送队列，可在上方卡片中立即发送或编辑";
  if (showPrimaryStop) return "停止生成";
  return undefined;
}

function VoiceConnectingInlineControls({ onCancel }: { onCancel: () => void }) {
  return (
    <div
      data-testid="composer-voice-connecting-controls"
      className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full border border-border-strong bg-surface pl-2.5 pr-1 text-xs font-medium text-muted [@media(hover:none)]:h-11"
    >
      <Loader2 size={12} aria-hidden className="animate-spin text-accent" />
      <span>连接中…</span>
      <button
        type="button"
        data-testid="composer-voice-cancel-btn"
        aria-label="取消语音连接"
        title="取消连接麦克风"
        onClick={onCancel}
        className="oc-btn-tactile oc-spring-press relative inline-flex size-7 items-center justify-center rounded-full text-muted outline-none transition-colors hover:bg-hover hover:text-fg focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:size-9 [@media(hover:none)]:before:absolute [@media(hover:none)]:before:-inset-1 [@media(hover:none)]:before:content-['']"
      >
        <X size={13} strokeWidth={2} aria-hidden />
      </button>
    </div>
  );
}

function renderVoiceButton(
  disabled: boolean | undefined, voiceState: VoiceState,
  voiceUnavailableReason: string | null, onVoiceClick: () => void,
) {
  const handleCancelVoice = () => {
    window.dispatchEvent(new CustomEvent(VOICE_CANCEL_EVENT));
  };
  const isLoading = voiceState === "connecting" || voiceState === "transcribing";
  const ariaLabel =
    voiceState === "recording"
      ? "停止录音"
      : voiceState === "connecting"
        ? "正在连接麦克风"
        : voiceState === "transcribing"
          ? "正在转写语音"
          : "语音输入";

  return (
    <>
      {voiceState === "connecting" && !disabled && (
        <VoiceConnectingInlineControls onCancel={handleCancelVoice} />
      )}
      {voiceState === "recording" && !disabled && (
        <VoiceRecordingInlineControls onCancel={handleCancelVoice} />
      )}
      <IconButton
        data-product-feature={PRODUCT_CAPABILITIES.voice.id}
        aria-label={ariaLabel}
        title={voiceUnavailableReason ?? ariaLabel}
        aria-busy={isLoading || undefined}
        aria-disabled={voiceUnavailableReason ? true : undefined}
        data-voice-unavailable={voiceUnavailableReason ? "true" : undefined}
        disabled={disabled || isLoading}
        onClick={onVoiceClick}
        className={cn(
          "oc-btn-tactile oc-spring-press size-8 shrink-0 rounded-full",
          COMPOSER_ACTION_CLASS,
          voiceState === "recording" && "oc-icon-badge-danger text-danger",
          voiceState === "connecting" && "text-accent",
          voiceUnavailableReason && "text-faint",
        )}
      >
        {isLoading ? (
          <Loader2 size={16} strokeWidth={1.75} className="animate-spin" />
        ) : voiceState === "recording" ? (
          <Square size={12} strokeWidth={1.75} className="fill-current" />
        ) : (
          <Mic size={16} strokeWidth={1.65} />
        )}
      </IconButton>
    </>
  );
}

function renderPrimaryButton(
  disabled: boolean | undefined, busy: boolean | undefined, stopping: boolean | undefined,
  swarmMode: boolean, att: ComposerAttachmentsState, pred: ComposerPredictionState,
  submitting: boolean, canSend: boolean, showRunningSend: boolean, showPrimaryStop: boolean,
  onPrimaryAction: (event: { isTrusted: boolean }) => void, actionReply = false, actionReplyHigh = false,
) {
  void busy;
  void pred;
  const toneClass =
    showPrimaryStop || stopping
      ? "oc-btn-primary-craft bg-primary text-primary-fg"
      : canSend
        ? swarmMode
          ? "oc-btn-accent-craft bg-accent text-accent-fg"
          : "oc-btn-primary-craft bg-primary text-primary-fg"
        : swarmMode
          ? "border border-accent/25 bg-accent-soft/75 text-accent/70"
          : "bg-hover text-faint";
  return (
    <button
      type="button"
      data-product-control
      aria-label={stopping ? "正在停止" : showPrimaryStop ? "停止" : actionReply ? "发送确认" : "发送"}
      aria-busy={stopping || submitting || undefined}
      title={actionReply ? "确认这项操作并通知助手" : resolvePrimaryButtonTitle(att[15], att[17], att[18], att[16], showRunningSend, showPrimaryStop)}
      onClick={onPrimaryAction}
      disabled={stopping || submitting || (!canSend && !showPrimaryStop) || disabled}
      className={cn(
        "oc-btn-tactile oc-spring-press oc-icon-nudge flex shrink-0 items-center justify-center rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-surface",
        actionReply
          ? cn(
              "relative inline-flex h-8 whitespace-nowrap px-3.5 text-caption font-medium [@media(hover:none)]:h-10",
              actionReplyHigh
                ? "oc-btn-danger-craft bg-danger text-danger-fg"
                : "oc-btn-primary-craft bg-primary text-primary-fg",
            )
          : cn("size-8", COMPOSER_ACTION_CLASS, toneClass),
      )}
    >
      {stopping || submitting ? (
        <Loader2 size={15} strokeWidth={2} className="animate-spin" />
      ) : showPrimaryStop ? (
        <Square size={11} strokeWidth={2} className="fill-current" />
      ) : actionReply ? (
        "发送确认"
      ) : (
        <ArrowUp size={16} strokeWidth={2.2} />
      )}
    </button>
  );
}

export function renderComposerBottomToolbar(
  disabled: boolean | undefined, busy: boolean | undefined, stopping: boolean | undefined,
  swarmMode: boolean, modelSlot: ReactNode, att: ComposerAttachmentsState,
  pred: ComposerPredictionState, voiceState: VoiceState, voiceUnavailableReason: string | null,
  onVoiceClick: () => void, plusSlot: ReactNode, attachSlot: ReactNode, submitting: boolean,
  canSend: boolean, showRunningSend: boolean, showPrimaryStop: boolean,
  onStopTurn: () => void, onPrimaryAction: (event: { isTrusted: boolean }) => void,
  actionReply = false, actionReplyHigh = false,
) {
  const [, , , , , , onFiles, fileRef, fileInputId] = att;
  const hasModelSlot = Boolean(modelSlot);
  return (
    <div
      className="oc-composer-tools mt-2.5 flex min-w-0 flex-nowrap items-center gap-0.5 min-[380px]:gap-1 sm:gap-1.5"
      data-testid="composer-tool-row"
    >
      {/* file input 用 sr-only(非 display:none)+ tabindex=-1,配合 <label htmlFor> 原生激活(T4 红线)。 */}
      <input
        data-product-feature={PRODUCT_CAPABILITIES.files.id}
        id={fileInputId}
        ref={fileRef}
        type="file"
        multiple
        disabled={disabled}
        tabIndex={-1}
        className="sr-only"
        aria-label="选择附件文件"
        onChange={(e) => void onFiles(Array.from(e.currentTarget.files ?? []))}
      />
      {/* OCV5-1492 / 1540：手机和桌面共用此栏。运行位置只在「＋」里选择，不在附件与模型之间另加按钮。 */}
      <span className="inline-flex shrink-0 items-center">{plusSlot}</span>
      {attachSlot}
      <div
        className={cn(
          "oc-composer-actions ml-auto flex max-w-full items-center justify-end gap-0.5 min-[380px]:gap-1 sm:gap-1.5",
          hasModelSlot ? "min-w-0 flex-1" : "shrink-0",
        )}
      >
        {hasModelSlot && (
          <div data-testid="composer-model-slot" className="oc-composer-models flex min-w-0 max-w-full items-center gap-0.5 min-[380px]:gap-1 sm:gap-1.5">
            {modelSlot}
          </div>
        )}
        {renderVoiceButton(disabled, voiceState, voiceUnavailableReason, onVoiceClick)}
        {showRunningSend && !disabled && (
          <button
            type="button"
            data-product-control
            data-testid="composer-inline-stop-btn"
            aria-label="停止"
            title="停止生成"
            onClick={onStopTurn}
            className={cn(
              "oc-btn-tactile oc-spring-press inline-flex size-8 shrink-0 items-center justify-center rounded-full border border-border bg-surface text-muted outline-none transition-colors hover:border-danger/35 hover:bg-danger-soft/80 hover:text-danger active:bg-danger-soft focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-surface",
              COMPOSER_ACTION_CLASS,
            )}
          >
            <Square size={10} strokeWidth={2} aria-hidden className="shrink-0 fill-current" />
          </button>
        )}
        {renderPrimaryButton(
          disabled, busy, stopping, swarmMode, att, pred, submitting, canSend,
          showRunningSend, showPrimaryStop, onPrimaryAction, actionReply, actionReplyHigh,
        )}
      </div>
    </div>
  );
}
