import { FileText, Film, Image, Loader2, Music2, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useReducer } from "react";
import { useBlobUrl } from "../../hooks/useBlobUrl";
import { StudioApiError, studioErrorText } from "../../lib/studio/api";
import { DIRECTOR_DOCUMENT_LIMIT, DIRECTOR_FILE_LIMIT, DIRECTOR_IMAGE_LIMIT, prepareDirectorFile } from "../../lib/studio/directorFiles";
import type { DirectorReference } from "../../lib/studio/workflowTypes";
import type { AuthSession } from "../../lib/types";
import { userFacingError } from "../../lib/userErrorView";

interface Attachment {
  key: string;
  name: string;
  image: boolean;
  abort: AbortController;
  ready?: Awaited<ReturnType<typeof prepareDirectorFile>>;
  error?: string;
}

/** Project-scoped, like the text draft, but never store file contents in browser storage.
 * Closing the drawer must not drop uploads. Removing a chip aborts pending reads and
 * disconnects it from the next turn; an uploaded project asset stays in the library.
 */
export function useDirectorFiles(auth: AuthSession, projectId: string, refresh: () => void) {
  const epoch = auth.snapshot().epoch;
  const owner = useMemo(() => ({ auth, projectId, epoch, seq: 0, items: new Map<string, Attachment>(), notice: "" }),
    [auth, projectId, epoch]);
  const [, invalidate] = useReducer((n: number) => n + 1, 0);
  useEffect(() => () => {
    for (const row of owner.items.values()) row.abort.abort();
    owner.items.clear();
  }, [owner]);

  const canAdd = useCallback((count: number, images: number) => {
    if (!count || owner.auth.snapshot().epoch !== owner.epoch) return false;
    owner.notice = "";
    const pictures = [...owner.items.values()].filter(f => f.image).length + images;
    if (owner.items.size + count > DIRECTOR_FILE_LIMIT || pictures > DIRECTOR_IMAGE_LIMIT) {
      owner.notice = `这批文件尚未添加。每次最多 ${DIRECTOR_FILE_LIMIT} 个文件，图片最多 ${DIRECTOR_IMAGE_LIMIT} 张。`;
      invalidate();
      return false;
    }
    return true;
  }, [owner]);

  const reuse = useCallback((file: DirectorReference, sha?: string) => {
    const image = file.kind === "image";
    if (!file.assetId && !file.documentText) return;
    if ([...owner.items.values()].some(row => file.assetId
      ? row.ready?.ref.assetId === file.assetId
      : row.name === file.label && row.ready?.ref.documentText === file.documentText)) return;
    if (!canAdd(1, image ? 1 : 0)) return;
    const key = "file:" + ++owner.seq;
    owner.items.set(key, {
      key, name: file.label, image, abort: new AbortController(),
      ready: { ref: { ...file, key }, sha },
    });
    invalidate();
  }, [owner, canAdd]);

  const add = (files: FileList | File[]) => {
    const batch = Array.from(files);
    if (!canAdd(batch.length, batch.filter(f => f.type.startsWith("image/")).length)) return;
    for (const file of batch) {
      const key = "file:" + ++owner.seq;
      const row: Attachment = { key, name: file.name, image: file.type.startsWith("image/"), abort: new AbortController() };
      owner.items.set(key, row);
      const active = () => auth.snapshot().epoch === owner.epoch && owner.items.get(key) === row;
      void prepareDirectorFile(auth, projectId, file, key, row.abort.signal).then(ready => {
        if (!active()) return;
        row.ready = ready;
        invalidate();
        if (ready.ref.assetId) refresh();
      }).catch(err => {
        if (!active()) return;
        row.error = err instanceof StudioApiError ? studioErrorText(err) :
          userFacingError(err, "无法读取，请检查文件格式或网络");
        invalidate();
      });
    }
    invalidate();
  };
  const rows = [...owner.items.values()];
  const refs = rows.flatMap(row => row.ready ? [row.ready.ref] : []);
  const length = refs.reduce((n, ref) => n + (ref.documentText?.length ?? 0), 0);
  const tooLong = length > DIRECTOR_DOCUMENT_LIMIT;
  const remove = (keys: string[]) => {
    for (const key of keys) {
      owner.items.get(key)?.abort.abort();
      owner.items.delete(key);
    }
    owner.notice = "";
    invalidate();
  };
  return {
    rows, refs, add, remove, reuse, blocked: tooLong || refs.length !== rows.length,
    notice: tooLong ? `文档文字合计超过 ${DIRECTOR_DOCUMENT_LIMIT} 字，请移除部分文档后分段发送。` : owner.notice,
  };
}

export type DirectorFiles = ReturnType<typeof useDirectorFiles>;

export function DirectorFileLabel({ auth, file, sha }: {
  auth: AuthSession; file: DirectorReference; sha?: string | null;
}) {
  const url = useBlobUrl(auth, file.kind === "image" ? sha : null);
  const Icon = file.kind === "video" ? Film : file.kind === "image" ? Image : file.kind === "audio" ? Music2 : FileText;
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5" title={file.label}>
      {url ? <img src={url} alt="" className="size-8 shrink-0 rounded-sm object-cover" /> :
        <Icon className="shrink-0 text-muted" size={15} />}
      <span className="truncate">{file.label}</span>
      {file.kind === "document" && <span className="shrink-0 text-muted">正文 {file.documentText?.length} 字</span>}
    </span>
  );
}

export function StudioDirectorAttachments({ files, auth }: { files: DirectorFiles; auth: AuthSession }) {
  if (!files.rows.length && !files.notice) return null;
  return (
    <div className="flex max-h-36 min-w-0 flex-wrap gap-1.5 overflow-y-auto" aria-label="待发送附件">
      {files.rows.map(row => (
        <div key={row.key} className="inline-flex min-w-0 max-w-full items-center gap-1 rounded-md border border-border bg-surface pl-1.5 pr-0.5 py-0.5 text-caption">
          {row.ready ? <DirectorFileLabel auth={auth} file={row.ready.ref} sha={row.ready.sha} /> : row.error ? (
            <span role="alert" className="min-w-0 break-all text-danger">{row.name}：{row.error}</span>
          ) : (
            <span role="status" className="inline-flex min-w-0 items-center gap-1 text-muted">
              <Loader2 size={14} className="shrink-0 motion-safe:animate-spin" />
              <span className="truncate">准备中 · {row.name}</span>
            </span>
          )}
          <button type="button" aria-label={"移除附件 " + row.name} title="取消本次引用，不删除已上传的项目素材"
            className="inline-flex size-6 shrink-0 items-center justify-center rounded text-muted hover:bg-hover hover:text-fg max-sm:size-11"
            onClick={() => files.remove([row.key])}><X size={13} /></button>
        </div>
      ))}
      {files.notice && <p role="alert" className="text-caption text-danger">{files.notice}</p>}
    </div>
  );
}
