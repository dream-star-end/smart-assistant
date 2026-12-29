import { Archive, RotateCcw, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import { apiErrorMessage } from "../lib/api";
import type { ChatProject, DeletedChatProject } from "../lib/types";
import { Alert, Button, EmptyState, Modal } from "./ui";

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * 已归档的项目(可取消归档)和 30 天内删除的项目(可恢复)。
 * 删除的列表在打开时现取;恢复/取消归档由调用方完成(含定时任务与看板的连带处理)。
 */
export function ProjectArchiveDialog({
  open,
  onOpenChange,
  archived,
  loadDeleted,
  onUnarchive,
  onRestore,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  archived: ChatProject[];
  loadDeleted: () => Promise<DeletedChatProject[]>;
  onUnarchive: (p: ChatProject) => Promise<void>;
  onRestore: (id: string) => Promise<boolean>;
}) {
  const [deleted, setDeleted] = useState<DeletedChatProject[] | null>(null);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);
  const [busy, setBusy] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    void reloadTick;
    let alive = true;
    setDeleted(null);
    setLoadErr(null);
    void loadDeleted()
      .then((rows) => {
        if (alive) setDeleted(rows);
      })
      .catch((err) => {
        if (alive) setLoadErr(apiErrorMessage(err, "加载最近删除的项目失败，请稍后重试。"));
      });
    return () => {
      alive = false;
    };
  }, [open, loadDeleted, reloadTick]);

  const daysLeft = (deletedAt: number) => Math.max(0, Math.ceil((deletedAt + 30 * DAY_MS - Date.now()) / DAY_MS));

  return (
    <Modal open={open} onOpenChange={onOpenChange} title="已归档和最近删除的项目" size="md">
      <div className="flex flex-col gap-4">
        <ArchivedProjectsSection
          archived={archived}
          busy={busy}
          onUnarchive={async (p) => {
            setBusy(p.id);
            try {
              await onUnarchive(p);
            } finally {
              setBusy(null);
            }
          }}
        />
        <section aria-label="最近删除的项目" className="oc-surface-card rounded-xl p-4">
          <div className="mb-3 flex items-center justify-between gap-2">
            <h3 className="flex items-center gap-2 text-section font-semibold text-fg">
              <span className="oc-icon-badge oc-icon-badge-danger size-7 rounded-md" aria-hidden>
                <Trash2 size={14} strokeWidth={1.75} />
              </span>
              最近删除（30 天内可恢复）
            </h3>
            {deleted && deleted.length > 0 && (
              <span className="oc-badge-craft rounded-full bg-hover px-2 py-0.5 text-caption font-medium tabular-nums text-muted">
                {deleted.length}
              </span>
            )}
          </div>
          {loadErr ? (
            <Alert
              tone="danger"
              action={
                <Button size="sm" variant="secondary" onClick={() => setReloadTick((n) => n + 1)}>
                  重试
                </Button>
              }
            >
              {loadErr}
            </Alert>
          ) : deleted === null ? (
            <p className="oc-surface-recessed rounded-lg px-3 py-3 text-caption text-faint">正在加载…</p>
          ) : deleted.length === 0 ? (
            <EmptyState icon={Trash2} title="没有最近删除的项目" />
          ) : (
            <ul className="flex flex-col gap-1.5">
              {deleted.map((d) => (
                <li
                  key={d.id}
                  className="oc-surface-recessed flex min-h-11 items-center gap-2 rounded-lg px-3 py-2"
                >
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-body font-medium text-fg" title={d.name}>
                      {d.name}
                    </span>
                    <span className="block text-caption tabular-nums text-faint">
                      {d.sessionCount} 个会话 · 还剩 {daysLeft(d.deletedAt)} 天
                    </span>
                  </span>
                  <Button
                    size="sm"
                    variant="secondary"
                    loading={busy === d.id}
                    onClick={async () => {
                      setBusy(d.id);
                      try {
                        if (await onRestore(d.id)) setDeleted((cur) => (cur ?? []).filter((x) => x.id !== d.id));
                      } finally {
                        setBusy(null);
                      }
                    }}
                  >
                    <RotateCcw size={14} aria-hidden /> 恢复
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </Modal>
  );
}

function ArchivedProjectsSection({
  archived,
  busy,
  onUnarchive,
}: {
  archived: ChatProject[];
  busy: string | null;
  onUnarchive: (p: ChatProject) => Promise<void>;
}) {
  return (
    <section aria-label="已归档的项目" className="oc-surface-card rounded-xl p-4">
      <div className="mb-3 flex items-center justify-between gap-2">
        <h3 className="flex items-center gap-2 text-section font-semibold text-fg">
          <span className="oc-icon-badge size-7 rounded-md" aria-hidden>
            <Archive size={14} strokeWidth={1.75} />
          </span>
          已归档
        </h3>
        {archived.length > 0 && (
          <span className="oc-badge-craft rounded-full bg-hover px-2 py-0.5 text-caption font-medium tabular-nums text-muted">
            {archived.length}
          </span>
        )}
      </div>
      {archived.length === 0 ? (
        <p className="oc-surface-recessed rounded-lg px-3 py-3 text-caption text-faint">
          没有归档的项目。项目菜单里的「归档」会把它收到这里。
        </p>
      ) : (
        <ul className="flex flex-col gap-1.5">
          {archived.map((p) => (
            <li
              key={p.id}
              className="oc-surface-recessed flex min-h-11 items-center gap-2 rounded-lg px-3 py-1.5"
            >
              <span className="min-w-0 flex-1 truncate text-body font-medium text-fg" title={p.name}>
                {p.name}
              </span>
              <Button
                size="sm"
                variant="secondary"
                loading={busy === p.id}
                onClick={() => void onUnarchive(p)}
              >
                取消归档
              </Button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
