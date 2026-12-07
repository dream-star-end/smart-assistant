import { cn } from "../../lib/utils";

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
  stopping?: boolean;
  attachFailed: boolean;
  uploading: boolean;
  draftVolatile: boolean;
  valueLength: number;
};

export function ComposerStatusStrip({
  stopping,
  attachFailed,
  uploading,
  draftVolatile,
  valueLength,
}: ComposerStatusStripProps) {
  const hasRuntimeStatus = Boolean(
    stopping || attachFailed || uploading || draftVolatile || valueLength > 2000,
  );
  if (!hasRuntimeStatus) {
    return null;
  }

  return (
    <div
      data-testid="composer-status-strip"
      className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5 border-b border-border/40 px-3.5 py-1.5 text-caption"
    >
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
