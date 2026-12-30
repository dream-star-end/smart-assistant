import { FileText, Image, Images, Music, Video } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { ApiError } from "../../lib/api";
import { type AlbumItem, memoryAlbum } from "../../lib/api/memoryAlbum";
import type { AuthSession } from "../../lib/types";
import { Alert, Button, EmptyState, Input, ListSkeleton, Sheet, Textarea, useConfirm, useToast } from "../ui";
import { TablePager, useTablePage } from "../ui/TablePager";
import { loadWithColdStartRetry } from "./MemoryShared";

const kinds = { image: "图片", document: "文档", audio: "音频", video: "视频" };
const icons = { image: Image, document: FileText, audio: Music, video: Video };
const date = (item: AlbumItem) => new Date(item.createdAt).toLocaleDateString("zh-CN");

function usePreviews(auth: AuthSession, items: AlbumItem[]) {
  const ids = items.filter((row) => row.preview).map((row) => row.id).join(",");
  const [thumbnails, setThumbnails] = useState<Record<string, string>>({});
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const epoch = auth.snapshot().epoch;
    setThumbnails({});
    if (ids) {
      void memoryAlbum.previews(auth, ids, signal).then((data) => {
        if (!signal.aborted && auth.snapshot().epoch === epoch) setThumbnails(data);
      }).catch(() => { /* Type icon remains usable without a preview. */ });
    }
    return () => controller.abort();
  }, [auth, ids]);
  return thumbnails;
}

function Preview({ item, src }: { item: AlbumItem; src?: string }) {
  const Icon = icons[item.kind];
  return (
    <span className="oc-surface-recessed flex aspect-[5/3] items-center justify-center overflow-hidden rounded-xl">
      {src?.startsWith("data:image/webp;base64,") ? (
        <img src={src} alt="" decoding="async" className="h-full w-full object-contain" />
      ) : <Icon className="text-muted" size={26} strokeWidth={1.6} aria-hidden="true" />}
    </span>
  );
}

function AlbumDetail({ auth, item, related, preview, onSelect, onChange }: {
  auth: AuthSession;
  item: AlbumItem;
  related: AlbumItem[];
  preview?: string;
  onSelect: (item: AlbumItem | null) => void;
  onChange: () => void;
}) {
  const noteId = useId();
  const [note, setNote] = useState(item.preference ?? "");
  const dirty = note.trim() !== (item.preference ?? "");
  const [busy, setBusy] = useState(false);
  const [stale, setStale] = useState(false);
  const [confirm, confirmEl] = useConfirm();
  const toast = useToast();
  const lock = useRef(false);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => { live.current = false; };
  }, []);
  const fallback = usePreviews(auth, preview === undefined ? [item] : []);
  const epoch = auth.snapshot().epoch;
  const current = () => live.current && auth.snapshot().epoch === epoch;
  async function leave(next: AlbumItem | null) {
    if (lock.current) return;
    if (dirty && !await confirm({
      title: "放弃修改？", body: "这条使用说明尚未保存。", confirmText: "放弃修改", cancelText: "继续编辑",
    })) return;
    if (current() && !lock.current) {
      if (stale) onChange();
      else onSelect(next);
    }
  }

  async function save(value: string | null) {
    if (lock.current || stale) return;
    if (value === null && !await confirm({
      title: "忘记这份素材？", body: "这条记忆和使用说明会被移除，原文件和对话不受影响。",
      confirmText: "确认忘记", danger: true,
    })) return;
    if (!current() || lock.current) return;
    lock.current = true;
    setBusy(true);
    try {
      await memoryAlbum.change(auth, item, value);
      if (!current()) return;
      toast(value === null ? "已忘记这份素材" : "已更新使用说明", "success");
      onChange();
    } catch (error) {
      if (!current()) return;
      if (error instanceof ApiError && error.status === 409) setStale(true);
      else if (error instanceof ApiError && error.status === 400) toast("请使用简短说明，避免填写私密信息。", "error");
      else toast("暂时无法更新，请稍后重试。", "error");
    } finally {
      lock.current = false;
      if (current()) setBusy(false);
    }
  }
  return (
    <Sheet open side="right" srTitle="素材详情" closeButton onOpenChange={(open) => { if (!open) void leave(null); }}
      className="z-[var(--z-modal)] w-full max-w-full bg-surface sm:w-[420px] sm:max-w-[420px]"
      overlayClassName="z-[var(--z-modal)]">
      <div className="flex min-h-0 flex-col gap-4 overflow-y-auto p-5 [overflow-wrap:anywhere]">
        <div className="pr-10">
          <h3 className="text-title font-semibold">{item.title}</h3>
          <p className="mt-1 text-caption text-muted">
            {[kinds[item.kind], date(item), item.project, item.version].filter(Boolean).join(" · ")}
          </p>
        </div>
        {item.preview && <Preview item={item} src={preview ?? fallback[item.id]} />}
        {item.task && <div><strong className="text-section">相关任务</strong><p className="mt-1 text-body">{item.task}</p></div>}
        {item.summary && <p className="text-body text-muted">{item.summary}</p>}
        <label htmlFor={noteId} className="flex flex-col gap-2 text-section font-medium">
          使用说明
          <Textarea id={noteId} rows={3} maxLength={160} value={note} disabled={busy || stale}
            onChange={(e) => setNote(e.target.value)} placeholder="例如：只参考版式，不沿用配色" />
        </label>
        {stale ? (
          <Alert tone="warning" action={<Button size="sm" onClick={() => void leave(null)}>刷新</Button>}>
            这条记忆已变化，请刷新后再修改。
          </Alert>
        ) : (
          <div className="flex flex-wrap justify-between gap-2">
            <Button variant="ghost" className="text-danger max-sm:min-h-11" disabled={busy} onClick={() => void save(null)}>
              忘记这份素材
            </Button>
            <Button variant="primary" className="max-sm:min-h-11" disabled={busy || !dirty || !note.trim()}
              onClick={() => void save(note.trim())}>保存说明</Button>
          </div>
        )}
        <p className="text-caption text-muted">忘记只影响这条记忆，不删除原文件和对话。</p>
        {related.length > 1 && !stale && (
          <section className="border-t border-border pt-3" aria-label="版本变化">
            <h4 className="mb-1 text-section font-medium">版本变化</h4>
            {related.map((row) => (
              <button key={row.id} type="button" className="flex min-h-11 w-full items-center gap-2 rounded-lg p-2 text-left text-body hover:bg-hover"
                disabled={busy || row.id === item.id} onClick={() => void leave(row)}>
                <span className="shrink-0 text-caption text-muted">{date(row)}</span>
                <span className="min-w-0 flex-1 truncate">{row.version || row.title}</span>
                {row.id === item.id && <span className="text-caption text-accent">正在查看</span>}
              </button>
            ))}
          </section>
        )}
      </div>
      {confirmEl}
    </Sheet>
  );
}

export default function MemoryAlbum({ auth }: { auth: AuthSession }) {
  const [rows, setRows] = useState<AlbumItem[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [query, setQuery] = useState("");
  const [kind, setKind] = useState("");
  const [selected, setSelected] = useState<AlbumItem | null>(null);
  const [refresh, setRefresh] = useState(0);
  function reload() {
    setSelected(null);
    setRows(null);
    setFailed(false);
    setRefresh((n) => n + 1);
  }
  useEffect(() => {
    void refresh;
    const controller = new AbortController();
    const { signal } = controller;
    const epoch = auth.snapshot().epoch;
    const active = () => !signal.aborted && auth.snapshot().epoch === epoch;
    void loadWithColdStartRetry(() => memoryAlbum.list(auth, signal), active)
      .then((items) => { if (active()) setRows(items); })
      .catch(() => { if (active()) setFailed(true); });
    return () => controller.abort();
  }, [auth, refresh]);
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (rows ?? []).filter((item) => (!kind || item.kind === kind) &&
      (!q || [item.title, item.project, item.task, item.version, date(item), item.preference, item.summary]
        .join(" ").toLowerCase().includes(q)));
  }, [kind, query, rows]);
  const { page, pageCount, setPage, pageRows } = useTablePage(filtered, 12);
  const previews = usePreviews(auth, pageRows);
  if (failed) return (
    <Alert tone="warning" action={<Button size="sm" onClick={reload}>重试</Button>}>
      暂时无法打开记忆相册。
    </Alert>
  );
  if (!rows) return <ListSkeleton rows={3} />;
  if (!rows.length) return (
    <EmptyState icon={Images} title="还没有素材记忆" hint="记住的图片、文档、音频和视频会在这里显示。" />
  );
  return (
    <section aria-label="素材与版本" className="flex min-w-0 flex-col gap-3 py-4">
      <Input type="search" placeholder="搜索素材、项目或任务…" aria-label="搜索素材、项目或任务"
        value={query} onChange={(e) => { setQuery(e.target.value); setPage(0); }} />
      <div className="flex flex-wrap gap-1">
        {Object.entries({ "": "全部", ...kinds }).map(([value, label]) => (
          <Button key={value} size="sm" aria-pressed={kind === value} className="max-sm:min-h-11"
            variant={kind === value ? "secondary" : "ghost"} onClick={() => { setKind(value); setPage(0); }}>
            {label}
          </Button>
        ))}
      </div>
      {!filtered.length && <p className="py-4 text-body text-muted">没有匹配的素材。</p>}
      <div className="garden-album-grid">
        {pageRows.map((item) => (
          <button key={item.id} type="button" onClick={() => setSelected(item)}
            className="oc-surface-card oc-surface-card-hover flex min-w-0 flex-col rounded-2xl p-2 text-left">
            <span className="w-full"><Preview item={item} src={previews[item.id]} /></span>
            <span className="mt-2 w-full truncate px-1 text-body font-medium">{item.title}</span>
            <span className="w-full truncate px-1 text-caption text-muted">
              {[kinds[item.kind], item.version || date(item), item.project].filter(Boolean).join(" · ")}
            </span>
          </button>
        ))}
      </div>
      <TablePager page={page} pageCount={pageCount} onPageChange={setPage} label="记忆相册" />
      {selected && (
        <AlbumDetail key={selected.id} auth={auth} item={selected} preview={previews[selected.id] ?? (pageRows.includes(selected) ? "" : undefined)}
          related={selected.group ? rows.filter((row) => row.group === selected.group) : []}
          onSelect={setSelected} onChange={reload} />
      )}
    </section>
  );
}
