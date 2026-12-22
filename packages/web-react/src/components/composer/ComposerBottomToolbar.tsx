import { ArrowUp, ChevronDown, Cloud, Loader2, Mic, Monitor, Square } from "lucide-react";
import { type ReactNode, useContext, useState } from "react";
import { useClientEnv } from "../../hooks/useClientEnv";
import type { VoiceState } from "../../hooks/useVoiceInput";
import { PRODUCT_CAPABILITIES } from "../../lib/productCapabilities";
import { cn } from "../../lib/utils";
import { ExecutionChoices, ExecutionMenuContext, executionLabel } from "../ExecutionEnvSwitch";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger, IconButton } from "../ui";
import type { ComposerAttachmentsState } from "./useComposerAttachments";
import type { ComposerPredictionState } from "./useComposerSlashAndPrefill";

function ComposerExecutionPill({ disabled }: { disabled?: boolean }) {
  const menu = useContext(ExecutionMenuContext);
  const { isDesktopApp } = useClientEnv();
  const [open, setOpen] = useState(false);
  if (!menu) return null;
  const { route } = menu;
  const desktop = route.executionEnv === "desktop";
  const capable = route.localModeAvailable && !route.killSwitch && (isDesktopApp || route.devices.length > 0);
  if (!desktop && !capable) return null;
  const Icon = desktop ? Monitor : Cloud;
  const label = executionLabel(route);
  const unavailable = desktop && route.awaitingConfirmation;
  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          disabled={disabled}
          data-product-control
          data-testid="composer-execution-pill"
          data-execution-env={route.executionEnv}
          aria-label={`运行位置：${label}`}
          title={desktop ? `在「${label}」运行，点击切换或查看` : "在云端运行，点击切换运行位置"}
          className={cn(
            "oc-btn-tactile oc-spring-press inline-flex h-8 max-w-[9.5rem] shrink-0 items-center gap-1.5 rounded-full border border-border bg-surface px-2.5 text-caption font-medium text-muted outline-none transition-colors hover:border-border-strong hover:bg-hover hover:text-fg focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-surface disabled:pointer-events-none disabled:opacity-50",
            desktop && "text-fg",
          )}
        >
          <Icon size={13.5} strokeWidth={1.75} aria-hidden className="shrink-0" />
          <span className="truncate">{label}</span>
          {desktop && (
            <span
              aria-hidden
              data-testid="composer-execution-pill-dot"
              data-online={!unavailable}
              className={cn("size-1.5 shrink-0 rounded-full", unavailable ? "bg-warning" : "bg-success")}
            />
          )}
          <ChevronDown
            size={12}
            strokeWidth={1.75}
            aria-hidden
            className={cn("shrink-0 text-faint transition-transform duration-150", open && "rotate-180")}
          />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="start"
        side="top"
        sideOffset={8}
        data-testid="composer-execution-popover"
        className="oc-surface-popover w-72 rounded-2xl p-1.5"
      >
        <ExecutionChoices close={() => setOpen(false)} />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** 使用实际命中盒，避免外扩的伪元素侵入相邻按钮。 */
const COMPOSER_ACTION_CLASS = "oc-mobile-target relative [@media(hover:none)]:size-11";

export const CIRCLE_TOOL_BTN_CLASS = cn(
  "oc-btn-tactile oc-spring-press inline-flex size-8 shrink-0 items-center justify-center rounded-full border border-border bg-surface text-muted outline-none hover:border-border-strong hover:bg-hover hover:text-fg active:bg-active focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-surface disabled:pointer-events-none disabled:opacity-50 [&_svg]:shrink-0",
  COMPOSER_ACTION_CLASS,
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
        "oc-btn-tactile oc-spring-press size-8 shrink-0 rounded-full",
        COMPOSER_ACTION_CLASS,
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
        "oc-btn-tactile oc-spring-press oc-icon-nudge flex size-8 shrink-0 items-center justify-center rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-surface",
        COMPOSER_ACTION_CLASS,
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
      <span className="inline-flex shrink-0 items-center">{plusSlot}</span>
      {attachSlot}
      <ComposerExecutionPill disabled={disabled} />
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
          showRunningSend, showPrimaryStop, onPrimaryAction,
        )}
      </div>
    </div>
  );
}
