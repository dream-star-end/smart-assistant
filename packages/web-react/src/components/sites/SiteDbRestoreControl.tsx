import { AlertTriangle, Upload } from "lucide-react";
import { type ChangeEvent, useEffect, useRef, useState } from "react";
import { useBeforeUnloadGuard } from "../../hooks/useUnsavedChangesGuard";
import { apiErrorMessage } from "../../lib/api";
import { sitesApi } from "../../lib/sitesApi";
import type { AuthSession } from "../../lib/types";
import { Alert, Button, Modal, Spinner, useConfirm, useToast } from "../ui";

export const SITE_DB_RESTORE_MAX_BYTES = 256 * 1024 * 1024;
const ALLOWED_BACKUP_EXT_RE = /\.(sqlite|db)$/i;

type RestoreStage = "uploading" | "verifying" | "refreshing";

function formatBackupSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 1024) return `${Math.max(0, Math.round(bytes))} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(kb >= 100 ? 0 : 1)} KB`;
  return `${(kb / 1024).toFixed(2)} MB`;
}

function estimateRestoreDurationHint(bytes: number): string {
  const mib = bytes / (1024 * 1024);
  if (mib < 5) return "文件较小，预计数秒内完成。";
  if (mib <= 50) return "预计需要 10–30 秒，请耐心等待。";
  return "备份文件较大（最高支持 256 MiB），预计需要 30–60 秒。";
}

function stageLabel(stage: RestoreStage): string {
  if (stage === "uploading") return "正在上传备份文件…";
  if (stage === "verifying") return "正在校验文件完整性并导入数据…";
  return "导入完成，正在刷新数据视图…";
}

export type SiteDbRestoreControlProps = {
  auth: AuthSession;
  slug: string;
  disabled?: boolean;
  onRestored?: () => Promise<void> | void;
};

function validateBackupFile(file: File): string | null {
  if (!ALLOWED_BACKUP_EXT_RE.test(file.name)) {
    return "仅支持上传 .sqlite 或 .db 格式的数据库备份文件";
  }
  if (file.size <= 0) {
    return "备份文件为空，请选择有效的 SQLite 备份文件";
  }
  if (file.size > SITE_DB_RESTORE_MAX_BYTES) {
    return "备份文件超出 256 MiB 大小限制，请精简后再试";
  }
  return null;
}

function useRestoreProgressTimer(
  restoring: boolean,
  restoreFile: { name: string; size: number } | null,
  setProgressPct: React.Dispatch<React.SetStateAction<number>>,
  setRestoreStage: React.Dispatch<React.SetStateAction<RestoreStage>>,
) {
  useEffect(() => {
    if (!restoring || !restoreFile) return;
    const stepMs = restoreFile.size > 20 * 1024 * 1024 ? 900 : 450;
    const timer = window.setInterval(() => {
      setProgressPct((prev) => {
        if (prev >= 88) return prev;
        const delta = prev < 55 ? 11 : prev < 75 ? 6 : 2;
        const next = Math.min(88, prev + delta);
        if (next >= 65) {
          setRestoreStage((cur) => (cur === "uploading" ? "verifying" : cur));
        }
        return next;
      });
    }, stepMs);
    return () => window.clearInterval(timer);
  }, [restoring, restoreFile, setProgressPct, setRestoreStage]);
}

function SiteDbRestoreProgressModal({
  open,
  restoreFile,
  restoreStage,
  progressPct,
}: {
  open: boolean;
  restoreFile: { name: string; size: number } | null;
  restoreStage: RestoreStage;
  progressPct: number;
}) {
  return (
    <Modal
      open={open}
      onOpenChange={() => {}}
      size="sm"
      mobile="center"
      hideClose
      title="正在恢复数据库备份"
    >
      {restoreFile && (
        <div data-testid="site-db-restore-progress" className="space-y-4">
          <div className="oc-surface-recessed flex items-center justify-between gap-2 rounded-xl px-3.5 py-2.5 text-caption">
            <span className="min-w-0 truncate font-medium text-fg" title={restoreFile.name}>
              {restoreFile.name}
            </span>
            <span className="shrink-0 font-mono tabular-nums text-muted">
              {formatBackupSize(restoreFile.size)}
            </span>
          </div>

          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2 text-meta">
              <span className="inline-flex items-center gap-2 font-medium text-fg">
                <Spinner size={14} />
                <span>{stageLabel(restoreStage)}</span>
              </span>
              <span className="font-mono text-caption tabular-nums text-muted">
                {progressPct}%
              </span>
            </div>
            <div
              role="progressbar"
              tabIndex={0}
              aria-label="数据库备份恢复进度"
              aria-valuenow={progressPct}
              aria-valuemin={0}
              aria-valuemax={100}
              className="h-2 w-full overflow-hidden rounded-full bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <div
                className="h-full rounded-full bg-accent transition-all duration-300"
                style={{ width: `${progressPct}%` }}
              />
            </div>
            <p className="text-caption text-muted">
              {estimateRestoreDurationHint(restoreFile.size)}
            </p>
          </div>

          <Alert tone="warning" density="compact" icon={<AlertTriangle size={14} />}>
            恢复期间请勿关闭或刷新页面，以免中断数据覆盖导入。
          </Alert>
        </div>
      )}
    </Modal>
  );
}

export function SiteDbRestoreControl({
  auth,
  slug,
  disabled = false,
  onRestored,
}: SiteDbRestoreControlProps) {
  const toast = useToast();
  const [confirmDialog, confirmDialogEl] = useConfirm();
  const inputRef = useRef<HTMLInputElement>(null);
  const slugRef = useRef(slug);
  slugRef.current = slug;
  const [restoring, setRestoring] = useState(false);
  const [restoreFile, setRestoreFile] = useState<{ name: string; size: number } | null>(null);
  const [restoreStage, setRestoreStage] = useState<RestoreStage>("uploading");
  const [progressPct, setProgressPct] = useState(0);

  useBeforeUnloadGuard(restoring);
  useRestoreProgressTimer(restoring, restoreFile, setProgressPct, setRestoreStage);

  const handleFileChange = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file || disabled || restoring) return;

    const validationErr = validateBackupFile(file);
    if (validationErr) {
      toast(validationErr, "error");
      return;
    }

    const reqSlug = slug;
    const ok = await confirmDialog({
      title: "确认覆盖恢复数据库？",
      body: `将使用备份文件「${file.name}」（${formatBackupSize(file.size)}，单文件上限 256 MiB）完全覆盖当前站点数据库。此操作不可逆，建议先点击「下载备份」留存当前数据；大文件恢复可能需 10–60 秒，期间请勿关闭页面。`,
      confirmText: "确认覆盖恢复",
      cancelText: "取消",
      danger: true,
    });
    if (ok !== true || slugRef.current !== reqSlug) return;

    setRestoreFile({ name: file.name, size: file.size });
    setRestoreStage("uploading");
    setProgressPct(12);
    setRestoring(true);
    try {
      const res = await sitesApi.restoreSiteDbBackup(auth, reqSlug, file);
      if (slugRef.current !== reqSlug) return;
      setRestoreStage("refreshing");
      setProgressPct(95);
      toast(
        `数据库备份已恢复（共 ${res.tableCount} 张表，${formatBackupSize(res.sizeBytes)}）`,
        "success",
      );
      await onRestored?.();
    } catch (e) {
      if (slugRef.current !== reqSlug) return;
      toast(apiErrorMessage(e, "恢复数据库备份失败", "toast"), "error");
    } finally {
      if (slugRef.current === reqSlug) {
        setRestoring(false);
        setRestoreFile(null);
        setProgressPct(0);
      }
    }
  };

  return (
    <>
      <input
        ref={inputRef}
        type="file"
        accept=".sqlite,.db"
        data-testid="site-db-restore-input"
        aria-label="选择 SQLite 数据库备份文件（支持 .sqlite / .db，最大 256 MiB）"
        className="sr-only"
        disabled={disabled || restoring}
        onChange={(e) => void handleFileChange(e)}
      />
      <Button
        type="button"
        variant="secondary"
        size="sm"
        title="支持上传 .sqlite / .db 数据库备份（最大 256 MiB）"
        disabled={disabled || restoring}
        loading={restoring}
        onClick={() => inputRef.current?.click()}
      >
        <Upload size={13} aria-hidden="true" />
        {restoring ? "正在恢复…" : "恢复备份"}
      </Button>
      <SiteDbRestoreProgressModal
        open={restoring && restoreFile !== null}
        restoreFile={restoreFile}
        restoreStage={restoreStage}
        progressPct={progressPct}
      />
      {confirmDialogEl}
    </>
  );
}
