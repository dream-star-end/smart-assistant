import { Upload, X } from "lucide-react";
import { uploadProgressText } from "../../lib/uploadProgressText";
import { Button, Progress, Spinner } from "../ui";

export interface LibraryUploadProgress {
  currentIndex: number;
  total: number;
  fileName: string;
  sentBytes: number;
  totalBytes: number;
  completedBytes: number;
  batchTotalBytes: number;
}

/** 生成单文件与批量计数进度文案，如「第 1/3 个 · 45%」。 */
export function formatLibraryUploadSummary(progress: LibraryUploadProgress): string {
  const pctText =
    progress.totalBytes > 0
      ? uploadProgressText(progress.sentBytes, progress.totalBytes)
      : progress.sentBytes > 0
        ? "处理中…"
        : "0%";
  const countText = `第 ${progress.currentIndex}/${progress.total} 个`;
  return pctText ? `${countText} · ${pctText}` : countText;
}

export function computeOverallUploadPercent(progress: LibraryUploadProgress): number {
  if (progress.batchTotalBytes > 0) {
    const activeBytes = Math.min(Math.max(0, progress.sentBytes), Math.max(0, progress.totalBytes));
    const ratio = (progress.completedBytes + activeBytes) / progress.batchTotalBytes;
    return Math.min(100, Math.max(0, Math.round(ratio * 100)));
  }
  return Math.min(100, Math.max(0, Math.round(((progress.currentIndex - 1) / Math.max(1, progress.total)) * 100)));
}

export function LibraryUploadProgressBanner({
  progress,
  onCancel,
}: {
  progress: LibraryUploadProgress;
  onCancel: () => void;
}) {
  const summary = formatLibraryUploadSummary(progress);
  const overallPct = computeOverallUploadPercent(progress);

  return (
    <output
      data-testid="library-upload-progress"
      aria-live="polite"
      className="flex flex-col gap-2 rounded-xl border border-accent/30 bg-accent-soft/45 px-3.5 py-2.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <Spinner size={14} className="shrink-0 text-accent" />
          <span className="truncate text-body font-medium text-fg">
            正在上传「{progress.fileName}」
          </span>
          <span className="shrink-0 text-caption font-medium tabular-nums text-accent">
            {summary}
          </span>
          {progress.total > 1 && (
            <span className="shrink-0 text-caption tabular-nums text-muted">
              总进度 {overallPct}%
            </span>
          )}
        </div>
        <Button
          variant="secondary"
          size="sm"
          onClick={onCancel}
          className="shrink-0 [@media(hover:none)]:min-h-11"
        >
          <X size={13} className="mr-1" aria-hidden="true" />
          取消上传
        </Button>
      </div>
      <Progress value={overallPct} size="sm" aria-label="上传总进度" />
    </output>
  );
}

export function LibraryDropOverlay({ visible }: { visible: boolean }) {
  if (!visible) return null;
  return (
    <div
      data-testid="library-drop-overlay"
      aria-hidden="true"
      className="pointer-events-none fixed inset-0 z-30 flex items-center justify-center bg-bg/75 p-6 backdrop-blur-xs"
    >
      <div className="flex max-w-sm flex-col items-center gap-2 rounded-2xl border-2 border-dashed border-accent bg-elevated px-8 py-7 text-center shadow-float">
        <span className="oc-icon-badge oc-icon-badge-accent size-11 rounded-xl">
          <Upload size={20} strokeWidth={1.75} />
        </span>
        <p className="text-section font-semibold text-fg">松开鼠标即可上传</p>
        <p className="text-caption text-muted">支持一次拖入多个参考资料文件</p>
      </div>
    </div>
  );
}
