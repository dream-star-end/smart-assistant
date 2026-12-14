import { ArrowUp, Loader2, Mic, Square } from "lucide-react";
import type { ReactNode } from "react";
import type { VoiceState } from "../../hooks/useVoiceInput";
import { PRODUCT_CAPABILITIES } from "../../lib/productCapabilities";
import { cn } from "../../lib/utils";
import { IconButton } from "../ui";
import type { ComposerAttachmentsState } from "./useComposerAttachments";
import type { ComposerPredictionState } from "./useComposerSlashAndPrefill";

/** 触屏端使用透明伪元素扩充命中热区至 44×44px，保持底栏圆按钮视觉紧凑（36px）与模型胶囊同高且单行不折行。 */
const COMPOSER_TOUCH_HIT_SLOP_CLASS =
  "relative [@media(hover:none)]:before:absolute [@media(hover:none)]:before:-inset-1 [@media(hover:none)]:before:content-['']";

export const CIRCLE_TOOL_BTN_CLASS = cn(
  "oc-btn-tactile oc-spring-press inline-flex size-8 shrink-0 items-center justify-center rounded-full border border-border bg-surface text-muted outline-none hover:border-border-strong hover:bg-hover hover:text-fg active:bg-active focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-surface disabled:pointer-events-none disabled:opacity-50 [@media(hover:none)]:size-9 [&_svg]:shrink-0",
  COMPOSER_TOUCH_HIT_SLOP_CLASS,
);

function resolvePrimaryButtonTitle(
  limitMsg: string | null, attachFailed: boolean, attachFailTitle: string, uploading: boolean,
  showRunningSend: boolean, showPrimaryStop: boolean, sendable: string | null,
): string | undefined {
  if (limitMsg) return limitMsg;
  if (attachFailed) return attachFailTitle;
  if (uploading) return "附件上传中";
  if (showRunningSend) return "加入待发送队列，可在上方卡片中立即发送或编辑";
  if (showPrimaryStop) return "停止生成";
  if (sendable) return "发送这句预测";
  return undefined;
}

function renderVoiceButton(
  disabled: boolean | undefined, voiceState: VoiceState,
  voiceUnavailableReason: string | null, onVoiceClick: () => void,
) {
  return (
    <IconButton
      data-product-feature={PRODUCT_CAPABILITIES.voice.id}
      aria-label={voiceState === "recording" ? "停止录音" : "语音输入"}
      title={voiceUnavailableReason ?? (voiceState === "recording" ? "停止录音" : "语音输入")}
      aria-disabled={voiceUnavailableReason ? true : undefined}
      data-voice-unavailable={voiceUnavailableReason ? "true" : undefined}
      disabled={disabled || voiceState === "transcribing"}
      onClick={onVoiceClick}
      className={cn(
        "oc-btn-tactile oc-spring-press size-8 shrink-0 rounded-full [@media(hover:none)]:size-9",
        COMPOSER_TOUCH_HIT_SLOP_CLASS,
        voiceState === "recording" && "oc-icon-badge-danger text-danger",
        voiceUnavailableReason && "text-faint",
      )}
    >
      {voiceState === "transcribing" ? (
        <Loader2 size={16} strokeWidth={1.75} className="animate-spin" />
      ) : voiceState === "recording" ? (
        <Square size={12} strokeWidth={1.75} className="fill-current" />
      ) : (
        <Mic size={16} strokeWidth={1.65} />
      )}
    </IconButton>
  );
}

function renderPrimaryButton(
  disabled: boolean | undefined, busy: boolean | undefined, stopping: boolean | undefined,
  swarmMode: boolean, att: ComposerAttachmentsState, pred: ComposerPredictionState,
  submitting: boolean, canSend: boolean, showRunningSend: boolean, showPrimaryStop: boolean,
  onPrimaryAction: () => void,
) {
  const hintId = pred[0];
  const sendable = pred[9];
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
      aria-label={stopping ? "正在停止" : showPrimaryStop ? "停止" : "发送"}
      aria-busy={stopping || submitting || undefined}
      aria-describedby={!busy && sendable ? hintId : undefined}
      title={resolvePrimaryButtonTitle(att[15], att[17], att[18], att[16], showRunningSend, showPrimaryStop, sendable)}
      onClick={onPrimaryAction}
      disabled={stopping || submitting || (!canSend && !showPrimaryStop) || disabled}
      className={cn(
        "oc-btn-tactile oc-spring-press oc-icon-nudge flex size-8 shrink-0 items-center justify-center rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-surface [@media(hover:none)]:size-9",
        COMPOSER_TOUCH_HIT_SLOP_CLASS,
        toneClass,
      )}
    >
      {stopping || submitting ? (
        <Loader2 size={15} strokeWidth={2} className="animate-spin" />
      ) : showPrimaryStop ? (
        <Square size={11} strokeWidth={2} className="fill-current" />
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
  onStopTurn: () => void, onPrimaryAction: () => void,
  executionEnvSlot?: ReactNode,
) {
  const [, , , , , , onFiles, fileRef, fileInputId] = att;
  const hasModelSlot = Boolean(executionEnvSlot || modelSlot);
  return (
    <div
      className="mt-2.5 flex min-w-0 flex-nowrap items-center gap-0.5 min-[380px]:gap-1 sm:gap-1.5"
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
      <span className="inline-flex shrink-0 items-center">{plusSlot}</span>
      {attachSlot}
      <div
        className={cn(
          "ml-auto flex max-w-full items-center justify-end gap-0.5 min-[380px]:gap-1 sm:gap-1.5",
          hasModelSlot ? "min-w-0 flex-1" : "shrink-0",
        )}
      >
        {hasModelSlot && (
          <div data-testid="composer-model-slot" className="flex min-w-0 max-w-full items-center gap-0.5 min-[380px]:gap-1 sm:gap-1.5">
            {executionEnvSlot}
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
              "oc-btn-tactile oc-spring-press inline-flex size-8 shrink-0 items-center justify-center rounded-full border border-border bg-surface text-muted outline-none transition-colors hover:border-danger/35 hover:bg-danger-soft/80 hover:text-danger active:bg-danger-soft focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-surface [@media(hover:none)]:size-9",
              COMPOSER_TOUCH_HIT_SLOP_CLASS,
            )}
          >
            <Square size={10} strokeWidth={2} aria-hidden className="shrink-0 fill-current" />
          </button>
        )}
        {renderPrimaryButton(
          disabled, busy, stopping, swarmMode, att, pred, submitting, canSend,
          showRunningSend, showPrimaryStop, onPrimaryAction,
        )}
      </div>
    </div>
  );
}
