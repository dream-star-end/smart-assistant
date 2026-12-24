import { Check, ChevronLeft, ChevronRight, Download, Expand, X, RotateCcw, ZoomIn, ZoomOut } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useBlobUrl } from "../../../hooks/useBlobUrl";
import { studioErrorText } from "../../../lib/studio/api";
import type { StudioProjectView, StudioTake } from "../../../lib/studio/types";
import { studioWorkflowApi } from "../../../lib/studio/workflowApi";
import { resolveNodeTakes, resolvePreviewTake } from "../../../lib/studio/workflowMedia";
import type { WorkflowNode } from "../../../lib/studio/workflowTypes";
import type { AuthSession } from "../../../lib/types";
import { Modal } from "../../ui/Modal";
import { isVideoTake, MediaThumb } from "../MediaThumb";

const CONTROL = "inline-flex shrink-0 min-h-9 min-w-9 items-center justify-center gap-1 rounded-md px-2 text-meta text-fg hover:enabled:bg-hover disabled:opacity-40 max-sm:min-h-11 max-sm:min-w-11";

export function NodeThumbnail({ auth, take, label, onOpen }: {
  auth: AuthSession; take: StudioTake; label: string; onOpen: () => void;
}) {
  const video = isVideoTake(take);
  return (
    <MediaThumb auth={auth} take={take} className="h-full w-full" playbackLabel={label}>
      <button type="button" aria-label={`放大预览 ${label}`} title={video ? "放大播放，查看全部版本" : "放大查看全部版本"}
        className={`absolute inset-x-0 top-0 flex cursor-zoom-in items-start justify-end p-1.5 ${video ? "bottom-10" : "bottom-0"}`}
        onClick={onOpen}>
        <span className="inline-flex size-6 items-center justify-center rounded-md bg-surface/90 text-fg shadow-soft">
          <Expand size={14} />
        </span>
      </button>
    </MediaThumb>
  );
}

function ZoomImage({ url, label, fail }: { url: string; label: string; fail: () => void }) {
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const drag = useRef<{ x: number; y: number } | null>(null);
  function change(next: number) {
    setZoom(Math.max(1, Math.min(next, 5)));
    setPan({ x: 0, y: 0 });
  }
  return (
    <>
      <div className={`absolute inset-0 touch-none overflow-hidden ${zoom > 1 ? "cursor-grab active:cursor-grabbing" : "cursor-zoom-in"}`}
        onDoubleClick={() => change(zoom === 1 ? 2 : 1)}
        onPointerDown={e => {
          if (zoom <= 1) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          drag.current = { x: e.clientX - pan.x, y: e.clientY - pan.y };
        }}
        onLostPointerCapture={() => { drag.current = null; }}
        onPointerMove={e => {
          if (!drag.current || !e.currentTarget.hasPointerCapture(e.pointerId)) return;
          const dx = (zoom - 1) * e.currentTarget.clientWidth / 2;
          const dy = (zoom - 1) * e.currentTarget.clientHeight / 2;
          setPan({ x: Math.max(-dx, Math.min(dx, e.clientX - drag.current.x)),
            y: Math.max(-dy, Math.min(dy, e.clientY - drag.current.y)) });
        }}>
        <img src={url} alt={label} draggable={false} className="size-full select-none object-contain"
          style={{ transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})` }} onError={fail} />
      </div>
      <div className="absolute bottom-3 left-1/2 flex -translate-x-1/2 items-center rounded-lg border border-border bg-elevated/95 p-0.5 shadow-soft">
        <button className={CONTROL} type="button" aria-label="缩小图片" disabled={zoom <= 1} onClick={() => change(zoom - 0.5)}><ZoomOut size={16} /></button>
        <button className={CONTROL} type="button" aria-label="适应窗口" title="适应窗口" onClick={() => change(1)}>{Math.round(zoom * 100)}%</button>
        <button className={CONTROL} type="button" aria-label="放大图片" disabled={zoom >= 5} onClick={() => change(zoom + 0.5)}><ZoomIn size={16} /></button>
      </div>
    </>
  );
}

function versionName(take: StudioTake) {
  return take.version > 0 ? "v" + take.version : "当前版本";
}

function TakeStage({ auth, label, take }: { auth: AuthSession; label: string; take: StudioTake }) {
  const url = useBlobUrl(auth, take.blobSha);
  const [failed, setFailed] = useState(false);
  const video = isVideoTake(take);
  const description = label + " · " + versionName(take);
  useEffect(() => setFailed(false), [url]);
  return (
    <>
      <div className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden bg-sidebar">
        {failed ? (
          <button type="button" className={CONTROL} onClick={() => setFailed(false)}><RotateCcw size={16} />媒体加载失败，点击重试</button>
        ) : !url ? <span role="status" className="text-meta text-muted">正在加载预览…</span>
        : video ? (
          <video controls playsInline preload="metadata" className="size-full object-contain"
            src={url} aria-label={description} onError={() => setFailed(true)}>
            <track kind="captions" />
          </video>
        ) : <ZoomImage url={url} label={description} fail={() => setFailed(true)} />}
      </div>
      <div className="flex min-w-0 items-center gap-2 border-t border-border px-3 py-1">
        <strong className="shrink-0 text-meta">{versionName(take)}</strong>
        <span className="truncate text-meta text-muted">{take.model || take.provider || label}</span>
        {take.durationMs ? <span className="shrink-0 text-meta text-muted">{+(take.durationMs / 1000).toFixed(2)} 秒</span> : null}
        {url && <a href={url} download={description} className={CONTROL + " ml-auto"} aria-label="下载当前版本">
          <Download size={16} /><span>下载</span>
        </a>}
      </div>
    </>
  );
}

export function WorkflowTakeViewer({ auth, view, node, initialId, opener, onClose, onAdopt }: {
  auth: AuthSession;
  view: StudioProjectView;
  node: WorkflowNode;
  initialId?: string;
  opener: HTMLElement | null;
  onClose: () => void;
  onAdopt?: (nodeId: string, takeId: string) => Promise<unknown> | void;
}) {
  const [selected, setSelected] = useState(initialId);
  const [archive, setArchive] = useState<StudioTake[]>([]);
  const [more, setMore] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const request = useRef<AbortController | null>(null);
  const projectId = view.project.id;
  const load = useCallback(async (before?: string) => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setLoading(true);
    setError("");
    try {
      const res = await studioWorkflowApi.nodeTakes(auth, projectId, node.id, before, controller.signal);
      if (!controller.signal.aborted) {
        setArchive(prev => [...prev, ...res.takes]);
        setMore(res.next);
      }
    } catch {
      if (!controller.signal.aborted) {
        setMore(before ?? "");
        setError("未能加载更早版本");
      }
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }, [auth, node.id, projectId]);
  useEffect(() => {
    if (view.moreTakesPossible) void load();
    return () => request.current?.abort();
  }, [view.moreTakesPossible, load]);

  const versions = useMemo(() => {
    const all = [...new Map([...archive, ...view.takes].map(t => [t.id, t])).values()];
    const versions = resolveNodeTakes(node, all).filter(t => t.status === "succeeded" && t.blobSha);
    const fallback = resolvePreviewTake(node, versions);
    return fallback && !versions.some(t => t.id === fallback.id) ? [fallback, ...versions] : versions;
  }, [node, archive, view.takes]);
  const idx = versions.findIndex(t => t.id === selected);
  const awaitingActive = selected && selected === node.activeTakeId && view.moreTakesPossible && idx < 0;
  const index = idx >= 0 ? idx : awaitingActive ? -1 : versions.length - 1;
  const current = versions[index];
  const adopted = current?.id === node.activeTakeId;
  const canAdopt = onAdopt && current && !current.id.startsWith("synthetic-") &&
    (current.ownerId === node.id || current.ownerId === node.config.shotId);
  const select = (take?: StudioTake) => {
    if (take && !pending) setSelected(take.id);
  };
  const adopt = async () => {
    if (pending || !onAdopt || !current || adopted) return;
    setError("");
    setPending(true);
    try { await onAdopt(node.id, current.id); }
    catch (err) { setError(studioErrorText(err)); }
    finally { setPending(false); }
  };

  return (
    <Modal open mobile="fullscreen" srTitle={node.label + " · 版本预览"}
      onOpenChange={open => { if (!open) onClose(); }}
      onCloseAutoFocus={e => { e.preventDefault(); opener?.focus({ preventScroll: true }); }}
      className="md:h-[88dvh] md:w-[min(94vw,80rem)] md:max-w-none" bodyClassName="overflow-hidden p-0">
      <div className="flex size-full min-h-0 flex-col" onKeyDown={e => {
        if (e.target instanceof Element && e.target.closest("select,video")) return;
        if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
          e.preventDefault();
          select(versions[index + (e.key === "ArrowLeft" ? -1 : 1)]);
        }
      }}>
        <header className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-2">
          <strong className="min-w-0 flex-1 truncate text-section">{node.label}</strong>
          {canAdopt && (adopted ? (
            <span className="inline-flex shrink-0 items-center gap-1 text-meta text-accent"><Check size={15} />已采纳</span>
          ) : (
            <button type="button" className="min-h-9 shrink-0 rounded-md bg-accent px-3 text-meta text-accent-fg disabled:opacity-50 max-sm:min-h-11"
              disabled={pending || node.status === "running" || node.status === "queued" || view.project.status === "canceled"}
              onClick={() => void adopt()}>{pending ? "采纳中…" : "采纳 v" + current.version}</button>
          ))}
          <button type="button" className={CONTROL} aria-label="关闭预览" onClick={onClose}><X size={18} /></button>
        </header>
        {current ? <TakeStage key={current.id} auth={auth} label={node.label} take={current} /> : (
          <div className="grid flex-1 place-items-center text-meta text-muted">{loading ? "正在加载版本…" : "没有可预览的版本"}</div>
        )}
        {error && <p role="alert" className="px-3 text-meta text-danger">{error}</p>}
        {(versions.length > 1 || more !== null || loading || (versions.length > 0 && !current)) && (
          <div className="flex min-w-0 shrink-0 flex-wrap items-center justify-center gap-2 border-t border-border px-3 py-2">
            {more !== null && <button type="button" className={CONTROL} disabled={loading}
              onClick={() => void load(more || undefined)}>{loading ? "加载中…" : "加载更早版本"}</button>}
            <button type="button" className={CONTROL} aria-label="上一版本" disabled={pending || index <= 0} onClick={() => select(versions[index - 1])}>
              <ChevronLeft size={18} />
            </button>
            {versions.length <= 5 ? versions.map(t => (
              <button key={t.id} type="button" aria-label={"预览版本 " + versionName(t)} aria-pressed={current?.id === t.id}
                className={CONTROL + " font-mono aria-pressed:bg-accent-soft aria-pressed:text-accent"}
                disabled={pending} onClick={() => select(t)}>{versionName(t)}{node.activeTakeId === t.id && <Check size={12} />}</button>
            )) : (
              <select aria-label="浏览全部版本" value={current?.id ?? ""} disabled={pending}
                className="min-h-9 max-w-[50%] truncate rounded-md border border-border bg-surface px-2 text-meta text-fg"
                onChange={e => setSelected(e.target.value)}>
                {!current && <option value="" disabled>请选择版本</option>}
                {versions.map(t => <option key={t.id} value={t.id}>
                  {versionName(t)} · {t.model || t.provider}{node.activeTakeId === t.id ? " · 已采纳" : ""}
                </option>)}
              </select>
            )}
            <button type="button" className={CONTROL} aria-label="下一版本" disabled={pending || index >= versions.length - 1}
              onClick={() => select(versions[index + 1])}><ChevronRight size={18} /></button>
          </div>
        )}
      </div>
    </Modal>
  );
}
