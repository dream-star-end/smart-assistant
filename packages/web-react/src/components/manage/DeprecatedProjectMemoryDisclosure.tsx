import { ChevronRight, RotateCcw } from "lucide-react";
import { useEffect, useState } from "react";
import { taskboardApi, type ProjectMemoryItem } from "../../lib/taskboard";
import type { AuthSession } from "../../lib/types";
import { cn } from "../../lib/utils";
import { Alert, Button, ListGroup, ListRow, ListSkeleton, useToast } from "../ui";
import { projectNoteStatus, readProjectNote } from "./MemoryProjectDetail";

function useDeprecatedProjectMemories(auth: AuthSession, projectId: string, open: boolean) {
  const [items, setItems] = useState<ProjectMemoryItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    void tick;
    if (!open || !projectId) return;
    let alive = true;
    setLoading(true);
    setErr(null);
    void taskboardApi
      .listProjectMemories(auth, projectId, "deprecated")
      .then((res) => {
        if (alive) setItems((res.official ?? []).filter((o) => o.projectId === projectId && o.deprecated));
      })
      .catch(() => {
        if (alive) setErr("加载已停用的项目记忆失败，请稍后重试。");
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [open, auth, projectId, tick]);

  return { items, loading, err, refresh: () => setTick((t) => t + 1) };
}

/** OCV5-840: 已废弃项目记忆的按需折叠视图，支持一键恢复，消解「只进不出」的不可逆焦虑。 */
export function DeprecatedProjectMemoryDisclosure({
  auth,
  projectId,
  onRestored,
}: {
  auth: AuthSession;
  projectId: string;
  onRestored: () => void;
}) {
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [busySlug, setBusySlug] = useState<string | null>(null);
  const { items, loading, err, refresh } = useDeprecatedProjectMemories(auth, projectId, open);

  const restore = async (item: ProjectMemoryItem) => {
    setBusySlug(item.slug);
    try {
      await taskboardApi.restoreProjectMemory(auth, projectId, item.slug);
      toast(`已恢复「${readProjectNote(item).title}」`, "success");
      refresh();
      onRestored();
    } catch {
      toast("恢复失败，请稍后重试。", "error");
    } finally {
      setBusySlug(null);
    }
  };

  return (
    <div className="pt-1">
      <Button
        variant="ghost"
        size="sm"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="-ml-3 gap-1 font-normal text-muted"
      >
        <ChevronRight size={13} aria-hidden="true" className={cn("transition-transform", open && "rotate-90")} />
        查看已停用的项目记忆
      </Button>
      {open && (
        <div className="mt-2">
          {loading ? (
            <ListSkeleton rows={2} />
          ) : err ? (
            <Alert tone="danger" density="compact" className="oc-callout oc-callout-danger rounded-xl">
              {err}
            </Alert>
          ) : items.length === 0 ? (
            <p className="oc-surface-recessed rounded-xl px-3.5 py-2.5 text-caption text-muted">
              没有已停用的项目记忆。
            </p>
          ) : (
            <ListGroup aria-label="已停用的项目记忆">
              {items.map((item) => (
                <ListRow
                  key={item.slug}
                  className="flex items-center justify-between gap-3 py-2.5"
                >
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-body font-medium text-muted">
                      {readProjectNote(item).title}
                    </div>
                    {projectNoteStatus(item) && <span className="text-caption text-muted">{projectNoteStatus(item)}</span>}
                  </div>
                  <Button
                    size="sm"
                    variant="secondary"
                    className="oc-btn-tactile oc-btn-secondary-craft shrink-0 gap-1"
                    loading={busySlug === item.slug}
                    disabled={busySlug !== null || Boolean(projectNoteStatus(item))}
                    onClick={() => void restore(item)}
                  >
                    <RotateCcw size={12} strokeWidth={1.8} aria-hidden="true" />
                    恢复
                  </Button>
                </ListRow>
              ))}
            </ListGroup>
          )}
        </div>
      )}
    </div>
  );
}
