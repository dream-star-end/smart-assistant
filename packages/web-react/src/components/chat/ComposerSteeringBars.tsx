import { cn } from "../../lib/utils";
import {
  COMPOSER_RECOVER_INTERRUPTED_LABEL,
  type ComposerSteeringView,
} from "./composerSteeringHelper";

type ComposerSteeringPillsProps = {
  steering: ComposerSteeringView;
  onRecoverInterrupted: () => void;
};

function ComposerSteeringPills({
  steering,
  onRecoverInterrupted,
}: ComposerSteeringPillsProps) {
  if (!steering.showInterruptedPill) return null;
  return (
    <button
      type="button"
      data-product-control
      data-testid="composer-recover-interrupted-pill"
      title={steering.interruptedPrompt ?? undefined}
      onClick={onRecoverInterrupted}
      className="oc-btn-tactile oc-btn-secondary-craft oc-spring-press inline-flex min-h-7 shrink-0 items-center gap-1 rounded-full px-2.5 py-0.5 text-caption font-medium text-accent [@media(hover:none)]:min-h-10"
    >
      {COMPOSER_RECOVER_INTERRUPTED_LABEL}
    </button>
  );
}

type ComposerRuntimeNoticesProps = {
  stopping?: boolean;
  attachFailed: boolean;
  uploading: boolean;
  draftVolatile: boolean;
  valueLength: number;
};

function ComposerRuntimeNotices({
  stopping,
  attachFailed,
  uploading,
  draftVolatile,
  valueLength,
}: ComposerRuntimeNoticesProps) {
  return (
    <>
      {stopping && (
        <output
          data-testid="composer-stopping-status"
          className="inline-flex items-center gap-1 text-caption text-muted"
          aria-live="polite"
        >
          正在停止…
        </output>
      )}
      {(attachFailed || uploading) && (
        <output
          data-testid="composer-send-blocked-reason"
          className={cn("text-caption", attachFailed ? "text-danger" : "text-faint")}
        >
          {attachFailed ? "有附件上传失败" : "附件上传中…"}
        </output>
      )}
      {draftVolatile && (
        <output
          data-testid="composer-draft-volatile"
          className="text-caption text-warning"
          title="草稿超过本地保存上限，只保留在内存中；刷新或关闭页面后不再恢复"
        >
          草稿过长，刷新后不保留
        </output>
      )}
      {valueLength > 2000 && (
        <span className="ml-auto shrink-0 text-caption text-faint tabular-nums">
          {valueLength} 字
        </span>
      )}
    </>
  );
}

export type ComposerStatusStripProps = {
  steering: ComposerSteeringView;
  onRecoverInterrupted: () => void;
  stopping?: boolean;
  attachFailed: boolean;
  uploading: boolean;
  draftVolatile: boolean;
  valueLength: number;
};

export function ComposerStatusStrip({
  steering,
  onRecoverInterrupted,
  stopping,
  attachFailed,
  uploading,
  draftVolatile,
  valueLength,
}: ComposerStatusStripProps) {
  const hasRuntimeStatus = Boolean(
    stopping || attachFailed || uploading || draftVolatile || valueLength > 2000,
  );
  if (!steering.showInterruptedPill && !hasRuntimeStatus) {
    return null;
  }

  return (
    <div
      data-testid="composer-status-strip"
      className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5 border-b border-border/40 px-3.5 py-1.5 text-caption"
    >
      <ComposerSteeringPills
        steering={steering}
        onRecoverInterrupted={onRecoverInterrupted}
      />
      <ComposerRuntimeNotices
        stopping={stopping}
        attachFailed={attachFailed}
        uploading={uploading}
        draftVolatile={draftVolatile}
        valueLength={valueLength}
      />
    </div>
  );
}
