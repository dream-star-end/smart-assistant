import { ChevronRight, PauseCircle } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { api } from "../../lib/api";
import type { AuthSession } from "../../lib/types";
import { Alert, Button, EmptyState, Input, ListGroup, ListRow, ListSkeleton, useToast } from "../ui";
import { MemoryDetailDrawer } from "./MemoryDetailDrawer";
import { memoryTitle, type MemoryFileMetaExt, type MemorySessionNavigation } from "./MemoryShared";

/** Fetch paused records only during an explicit visit. Never merge them into the active index. */
export function MemoryPausedPanel({
  auth, agentId, onChanged, memorySession,
}: {
  auth: AuthSession;
  agentId: string;
  onChanged: () => void;
  memorySession?: MemorySessionNavigation;
}) {
  const toast = useToast();
  const [files, setFiles] = useState<MemoryFileMetaExt[] | null>(null);
  const [current, setCurrent] = useState<MemoryFileMetaExt | null>(null);
  const [failed, setFailed] = useState(false);
  const [query, setQuery] = useState("");
  const [tick, setTick] = useState(0);
  const reload = () => setTick((n) => n + 1);

  useEffect(() => {
    void tick;
    let alive = true;
    setFailed(false);
    void api.getPausedMemories(auth, agentId)
      .then((items) => {
        if (!alive) return;
        const today = new Date().toISOString().slice(0, 10);
        setFiles(items.map((item) => {
          const expiresAt = item.expiresAt ?? item.expires;
          const expired = item.expired || Boolean(expiresAt && /^\d{4}-\d{2}-\d{2}$/.test(expiresAt)
            && Number.isFinite(Date.parse(expiresAt)) && new Date(expiresAt).toISOString().slice(0, 10) === expiresAt
            && expiresAt < today);
          return { ...item, expiresAt, expired };
        })
          .sort((a, b) => b.mtimeMs - a.mtimeMs));
      })
      .catch(() => { if (alive) setFailed(true); });
    return () => { alive = false; };
  }, [auth, agentId, tick]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return files?.filter((item) => !q || `${memoryTitle(item)} ${item.description}`.toLowerCase().includes(q)) ?? [];
  }, [files, query]);

  return (
    <section className="flex flex-col gap-3 py-4" aria-label="已暂停的记忆">
      <p className="text-body text-muted">
        暂停期间不会使用这些记忆。未过期的记忆可以恢复；忘记后无法找回，原对话不受影响。
      </p>
      {failed ? (
        <Alert tone="warning" action={<Button size="sm" onClick={reload}>重试</Button>}>
          暂时无法查看已暂停的记忆，请稍后重试。
        </Alert>
      ) : !files ? <ListSkeleton rows={3} /> : !files.length ? (
        <EmptyState icon={PauseCircle} title="还没有已暂停的记忆" hint="在记忆详情中选择「暂停使用」后，可在这里恢复。" />
      ) : (
        <>
          <Input type="search" aria-label="搜索已暂停的记忆" placeholder="搜索已暂停的记忆…"
            value={query} onChange={(e) => setQuery(e.target.value)} />
          <ListGroup>
            {filtered.length === 0 && <p className="p-4 text-body text-muted">没有匹配的记忆。</p>}
            {filtered.map((item) => (
              <ListRow key={item.file}>
                <button type="button" className="flex min-h-11 w-full items-center gap-3 px-4 py-3 text-left hover:bg-hover"
                  onClick={() => setCurrent(item)}>
                  <PauseCircle size={16} className="shrink-0 text-muted" aria-hidden="true" />
                  <span className="min-w-0 flex-1">
                    <span className="line-clamp-2 text-section font-medium [overflow-wrap:anywhere]">{memoryTitle(item)}</span>
                    {item.expired && <span className="text-caption text-muted">已过期，不能恢复使用</span>}
                    {item.description && item.description !== memoryTitle(item) && (
                      <span className="line-clamp-2 text-body text-muted [overflow-wrap:anywhere]">{item.description}</span>
                    )}
                  </span>
                  <ChevronRight size={16} className="shrink-0 text-faint" aria-hidden="true" />
                </button>
              </ListRow>
            ))}
          </ListGroup>
        </>
      )}
      {current && (
        <MemoryDetailDrawer mode="edit" open key={current.file} file={current}
          auth={auth} agentId={agentId} memorySession={memorySession}
          onClose={() => setCurrent(null)} onReload={reload} onDeleted={() => setCurrent(null)}
          onPauseChanged={(action) => {
            setFiles((items) => items?.filter((item) => item.file !== current.file) ?? null);
            setCurrent(null);
            toast(action === "resume" ? "已恢复这条记忆" : "已忘记这条记忆", "success");
            reload();
            onChanged();
          }} />
      )}
    </section>
  );
}
