import { FolderKanban, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { ApiError } from "../../lib/api";
import { type ProjectMemoryItem, taskboardApi } from "../../lib/taskboard";
import type { AuthSession } from "../../lib/types";
import { Alert, Button, IconButton, Sheet, Textarea, useConfirm } from "../ui";
import { deriveTitleFallback, parseMemoryDoc } from "./MemoryShared";

// Keep the original metadata verbatim, including fields the editor does not know.
export function readProjectNote(item: ProjectMemoryItem) {
  const raw = (item.tampered ? "" : item.content ?? "").replace(/\r\n/g, "\n");
  const { front, body } = parseMemoryDoc(raw);
  const prefix = front ? raw.slice(0, raw.length - body.length) : "";
  const title = body.trim() ? deriveTitleFallback(body, 54) : "项目约定";
  return { prefix, body, title };
}

export function projectNoteStatus(item: ProjectMemoryItem) {
  if (item.tampered || !item.content?.trim()) return "暂时无法读取";
  const date = item.expires?.trim();
  if (date && /^\d{4}-\d{2}-\d{2}$/.test(date) && Number.isFinite(Date.parse(date))
    && new Date(date).toISOString().slice(0, 10) === date
    && date < new Date().toISOString().slice(0, 10)) return "已过期";
  return null;
}

export function MemoryProjectDetail({
  auth, item, projectName, onClose, onSaved,
}: {
  auth: AuthSession;
  item: ProjectMemoryItem;
  projectName?: string;
  onClose: () => void;
  onSaved: (item: ProjectMemoryItem) => void;
}) {
  const { prefix, body, title } = readProjectNote(item);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(body);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [confirm, confirmEl] = useConfirm();
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => { live.current = false; };
  }, []);
  const status = projectNoteStatus(item);
  const canEdit = Boolean(body.trim() && item.contentSha256 && !item.deprecated && !status);

  const guardedClose = async (cancelEdit = false) => {
    if (busy) return;
    if (draft !== body && !await confirm({
      title: "放弃未保存的修改？",
      body: "离开后，本次改动将丢失。",
      confirmText: "放弃修改",
      cancelText: "继续编辑",
      danger: true,
    })) return;
    if (!live.current) return;
    if (cancelEdit) {
      setDraft(body);
      setEditing(false);
      setError("");
    } else onClose();
  };

  const save = async () => {
    if (busy || !draft.trim() || !canEdit || draft === body) return;
    const epoch = auth.snapshot().epoch;
    const current = () => live.current && auth.snapshot().epoch === epoch;
    setBusy(true);
    setError("");
    try {
      const result = await taskboardApi.updateProjectMemory(
        auth, item.projectId, item.slug, item.version, prefix + draft, item.contentSha256,
      );
      if (!current()) return;
      if (result.official.projectId !== item.projectId || result.official.slug !== item.slug) {
        setError("未能核对保存结果，请返回后刷新。");
        return;
      }
      onSaved(result.official);
    } catch (e) {
      if (!current()) return;
      setError(e instanceof ApiError && e.status === 409
        ? "这条约定已变化，未覆盖新内容。请复制你的修改，返回后重新打开。"
        : "这次没有保存成功，请稍后重试。");
    } finally {
      if (current()) setBusy(false);
    }
  };

  return (
    <Sheet open onOpenChange={(next) => { if (!next) void guardedClose(); }}
      side="right" srTitle="项目约定详情" overlayClassName="z-[var(--z-modal)]"
      className="z-[var(--z-modal)] w-full max-w-full bg-surface sm:w-[420px] sm:max-w-[420px]">
      <div className="flex h-full min-h-0 flex-col" data-testid="project-memory-detail">
        <div className="flex items-center justify-between border-b border-border px-4 py-3">
          <h2 className="text-title font-semibold">{editing ? "修改项目约定" : "记忆详情"}</h2>
          <IconButton size="sm" shape="square" className="size-11" aria-label="关闭详情"
            onClick={() => void guardedClose()} disabled={busy}><X size={18} /></IconButton>
        </div>
        <div className="min-h-0 flex-1 space-y-5 overflow-y-auto p-5">
          <div className="garden-detail garden-folder oc-surface-card">
            <img alt="" src="/memory-garden/folder.webp" />
            <span className="text-caption text-muted">项目约定</span>
            <strong>{title}</strong>
          </div>
          <div className="text-body">
            <div className="flex items-start justify-between gap-2">
              <span className="shrink-0 text-muted">使用范围</span>
              <strong className="inline-flex min-w-0 items-center gap-1.5 font-medium [overflow-wrap:anywhere]">
                <FolderKanban className="shrink-0" size={15} />
                仅限{projectName || "当前项目"}
              </strong>
            </div>
            <p className="mt-2 text-caption text-muted">{status ? `${status}，不会用于项目对话。` : "不会影响其他项目。"}</p>
          </div>
          <section className="border-t border-border pt-4">
            <h3 className="mb-2 text-section font-semibold">约定内容</h3>
            {editing ? (
              <Textarea aria-label="修改约定内容" value={draft} rows={9} disabled={busy}
                onChange={(e) => setDraft(e.target.value)} />
            ) : (
              <p className="oc-surface-recessed whitespace-pre-wrap rounded-xl p-3 text-body leading-relaxed [overflow-wrap:anywhere]">
                {body}
              </p>
            )}
          </section>
          {error && <Alert tone="warning">{error}</Alert>}
        </div>
        {canEdit && (
          <div className="flex items-center gap-2 border-t border-border p-4">
            {editing && (
              <Button variant="ghost" onClick={() => void guardedClose(true)} disabled={busy}>取消</Button>
            )}
            <Button variant="primary" className="min-h-11 flex-1" loading={busy}
              disabled={editing && (!draft.trim() || draft === body)}
              onClick={() => editing ? void save() : setEditing(true)}>
              {editing ? "保存修改" : "修改记忆"}
            </Button>
          </div>
        )}
        {confirmEl}
      </div>
    </Sheet>
  );
}
