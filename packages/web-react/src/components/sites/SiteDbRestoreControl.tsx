import { Upload } from "lucide-react";
import { type ChangeEvent, useRef, useState } from "react";
import { apiErrorMessage } from "../../lib/api";
import { sitesApi } from "../../lib/sitesApi";
import type { AuthSession } from "../../lib/types";
import { Button, useConfirm, useToast } from "../ui";

export const SITE_DB_RESTORE_MAX_BYTES = 256 * 1024 * 1024;
const ALLOWED_BACKUP_EXT_RE = /\.(sqlite|db)$/i;

function formatBackupSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 1024) return `${Math.max(0, Math.round(bytes))} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(kb >= 100 ? 0 : 1)} KB`;
  return `${(kb / 1024).toFixed(2)} MB`;
}

export type SiteDbRestoreControlProps = {
  auth: AuthSession;
  slug: string;
  disabled?: boolean;
  onRestored?: () => Promise<void> | void;
};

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

  const handleFileChange = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file || disabled || restoring) return;

    if (!ALLOWED_BACKUP_EXT_RE.test(file.name)) {
      toast("仅支持上传 .sqlite 或 .db 格式的数据库备份文件", "error");
      return;
    }
    if (file.size <= 0) {
      toast("备份文件为空，请选择有效的 SQLite 备份文件", "error");
      return;
    }
    if (file.size > SITE_DB_RESTORE_MAX_BYTES) {
      toast("备份文件超出 256 MiB 大小限制，请精简后再试", "error");
      return;
    }

    const reqSlug = slug;
    const ok = await confirmDialog({
      title: "确认覆盖恢复数据库？",
      body: `将使用备份文件「${file.name}」（${formatBackupSize(file.size)}，单文件上限 256 MiB）完全覆盖当前站点数据库。此操作不可逆，建议先点击「下载备份」留存当前数据。`,
      confirmText: "确认覆盖恢复",
      cancelText: "取消",
      danger: true,
    });
    if (ok !== true || slugRef.current !== reqSlug) return;

    setRestoring(true);
    try {
      const res = await sitesApi.restoreSiteDbBackup(auth, reqSlug, file);
      if (slugRef.current !== reqSlug) return;
      toast(
        `数据库备份已恢复（共 ${res.tableCount} 张表，${formatBackupSize(res.sizeBytes)}）`,
        "success",
      );
      await onRestored?.();
    } catch (e) {
      if (slugRef.current !== reqSlug) return;
      toast(apiErrorMessage(e, "恢复数据库备份失败", "toast"), "error");
    } finally {
      if (slugRef.current === reqSlug) setRestoring(false);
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
        恢复备份
      </Button>
      {confirmDialogEl}
    </>
  );
}
