import { ChevronRight, Copy, Download, File as FileIcon, Folder, FolderOpen, Link2, Pin } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { AuthEpochStaleError, api } from "../../lib/api";
import { formatBytes, saveBlob } from "../../lib/chat/download";
import type { ProjectWorkspaceListing } from "../../lib/taskboard";
import type { AuthSession } from "../../lib/types";
import { Alert, Button, Card, EmptyState, IconButton, Skeleton, TimeAgo, useToast } from "../ui";

/** 与容器接口一致：经主服务代理最多带回 2 MB。 */
const FOLDER_DOWNLOAD_MAX_BYTES = 2 * 1024 * 1024;

/**
 * 项目文件夹（只读）：本项目会话干活的那个目录。可以逐级浏览、下载文件、把文件「加入常用」
 * （复制一份到项目文件并设为常用，之后每轮都会带上）。lib/taskboard 动态引入，不进首屏。
 */
export function ProjectFolderBrowser({
  chatProjectId,
  boardProjectId,
  authSession,
  onPinned,
  onExportLargeFile,
}: {
  chatProjectId: string;
  boardProjectId: string;
  authSession: AuthSession;
  /** 加入常用成功后（让文件列表重拉）。 */
  onPinned?: () => void;
  /** 可选：>2 MB 文件受限于网关代理响应上限（2 MB），由宿主发起一条会话指令让专家导出到「产出」签名直链下载。 */
  onExportLargeFile?: (relPath: string, name: string) => void;
}) {
  const toast = useToast();
  const [path, setPath] = useState("");
  const [listing, setListing] = useState<ProjectWorkspaceListing | null>(null);
  const [error, setError] = useState<"none" | "load" | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(
    async (next: string) => {
      setError(null);
      try {
        const { taskboardApi } = await import("../../lib/taskboard");
        const got = await taskboardApi.listProjectWorkspace(authSession, boardProjectId, next);
        setListing(got);
        setPath(got.path);
      } catch (e) {
        const status = (e as { status?: number }).status;
        setListing(null);
        setError(status === 404 && next === "" ? "none" : "load");
      }
    },
    [authSession, boardProjectId],
  );

  useEffect(() => {
    setPath("");
    setListing(null);
    void load("");
  }, [load]);

  const childPath = (name: string) => (path ? `${path}/${name}` : name);

  const fetchFile = async (rel: string) => {
    const { taskboardApi } = await import("../../lib/taskboard");
    return taskboardApi.fetchProjectWorkspaceFile(authSession, boardProjectId, rel);
  };

  const download = async (name: string) => {
    const rel = childPath(name);
    setBusy(rel);
    try {
      saveBlob(await fetchFile(rel), name);
    } catch {
      toast("下载失败，请稍后再试", "error");
    } finally {
      setBusy(null);
    }
  };

  const pin = async (name: string) => {
    const rel = childPath(name);
    // The file belongs to the account that clicked. A logout or account switch
    // reuses the same AuthSession object and bumps its epoch, so every step
    // checks the epoch it started with (uploadFile pins it too).
    const startEpoch = authSession.snapshot().epoch;
    const switched = () => authSession.snapshot().epoch !== startEpoch;
    setBusy(rel);
    try {
      const blob = await fetchFile(rel);
      if (switched()) return;
      const stored = await api.uploadFile(authSession, new File([blob], name, { type: blob.type }));
      if (switched()) return;
      const asset = await api.createProjectAsset(authSession, {
        projectId: chatProjectId,
        source: "upload",
        name,
        url: stored.url,
        mime: stored.mimeType,
        size: stored.size ?? blob.size,
        digest: stored.digest,
      });
      if (switched()) return;
      await api.patchProjectAsset(authSession, asset.id, { pinned: true });
      toast(`已把「${name}」加入常用`, "success");
      onPinned?.();
    } catch (e) {
      if (!(e instanceof AuthEpochStaleError)) toast("加入常用失败，请稍后再试", "error");
    } finally {
      setBusy(null);
    }
  };

  const copyExportPrompt = async (rel: string, name: string) => {
    const prompt = `请把项目工作区里的文件「${rel}」导出为可下载文件。`;
    try {
      await navigator.clipboard.writeText(prompt);
      toast(`已复制「${name}」的导出指令，发给本项目会话中的助手即可在「产出」页签下载`, "success");
    } catch {
      toast(`请在项目会话中让助手导出「${rel}」，完成后可在「产出」页签下载`, "info");
    }
  };

  const crumbs = path ? path.split("/") : [];

  return (
    <Card padding="md" className="flex min-w-0 flex-col gap-3" data-testid="project-folder">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2.5">
          <span className="oc-icon-badge oc-icon-badge-accent size-7 rounded-md" aria-hidden="true">
            <FolderOpen size={14} strokeWidth={1.75} />
          </span>
          <h2 className="text-section font-semibold text-fg">项目文件夹</h2>
        </div>
        {listing?.shared && (
          <span className="oc-badge-craft rounded-full bg-hover px-2.5 py-0.5 text-caption text-faint">
            共用的默认工作区，其他项目的文件也在这里
          </span>
        )}
      </div>
      {error === "none" ? (
        <p className="oc-surface-recessed rounded-lg px-3.5 py-3 text-caption text-faint">
          这个项目没有自己的文件夹。会话产出的文件在「产出」页签里。
        </p>
      ) : error === "load" ? (
        <Alert tone="danger" title="项目文件夹没有加载出来">
          <Button size="sm" variant="secondary" onClick={() => void load(path)}>
            重试
          </Button>
        </Alert>
      ) : !listing ? (
        <div className="flex flex-col gap-2">
          <Skeleton className="h-8 w-full" />
          <Skeleton className="h-8 w-2/3" />
        </div>
      ) : (
        <>
          <nav
            aria-label="当前位置"
            className="oc-surface-recessed flex min-w-0 flex-wrap items-center gap-1 rounded-lg px-2.5 py-1.5 text-meta"
          >
            <button
              type="button"
              className="rounded-md px-1.5 py-0.5 font-medium text-muted transition-colors hover:bg-surface hover:text-fg"
              onClick={() => void load("")}
            >
              根目录
            </button>
            {crumbs.map((c, i) => (
              <span key={`${i}-${c}`} className="flex min-w-0 items-center gap-1">
                <ChevronRight size={12} aria-hidden className="text-faint" />
                <button
                  type="button"
                  className="min-w-0 truncate rounded-md px-1.5 py-0.5 font-medium text-muted transition-colors hover:bg-surface hover:text-fg"
                  onClick={() => void load(crumbs.slice(0, i + 1).join("/"))}
                >
                  {c}
                </button>
              </span>
            ))}
          </nav>
          {listing.entries.length === 0 ? (
            <EmptyState icon={FolderOpen} title="这个文件夹是空的" />
          ) : (
            <ul className="divide-y divide-border/50 rounded-xl border border-border/70 bg-bg/30">
              {listing.entries.map((e) => {
                const rel = childPath(e.name);
                return (
                  <li
                    key={e.name}
                    data-testid="project-folder-entry"
                    className="flex min-h-11 min-w-0 items-center gap-2.5 px-3 py-1 transition-colors first:rounded-t-xl last:rounded-b-xl hover:bg-hover/60"
                  >
                    {e.type === "dir" ? (
                      <button
                        type="button"
                        className="flex min-w-0 flex-1 items-center gap-2.5 text-left"
                        onClick={() => void load(rel)}
                      >
                        <span className="oc-icon-badge oc-icon-badge-accent size-6 rounded-md" aria-hidden="true">
                          <Folder size={13} strokeWidth={1.75} />
                        </span>
                        <span className="min-w-0 truncate text-body font-medium text-fg">{e.name}</span>
                      </button>
                    ) : (
                      <span className="flex min-w-0 flex-1 items-center gap-2.5">
                        <span className="oc-icon-badge size-6 rounded-md" aria-hidden="true">
                          {e.type === "link" ? (
                            <Link2 size={13} strokeWidth={1.75} />
                          ) : (
                            <FileIcon size={13} strokeWidth={1.75} />
                          )}
                        </span>
                        <span className="min-w-0 truncate font-mono text-meta text-fg">{e.name}</span>
                      </span>
                    )}
                    {e.type === "file" && (e.size ?? 0) > FOLDER_DOWNLOAD_MAX_BYTES && (
                      <div className="flex shrink-0 items-center gap-2">
                        <span
                          className="text-caption tabular-nums text-faint"
                          title="当前不支持直接下载超过 2 MB 的工作区文件，可在会话中让助手导出后从「产出」页签下载"
                        >
                          {formatBytes(e.size)} · 超过 2 MB，需经会话导出
                        </span>
                        <Button
                          size="sm"
                          variant="secondary"
                          aria-label={`导出大文件 ${e.name}`}
                          onClick={() => {
                            if (onExportLargeFile) onExportLargeFile(rel, e.name);
                            else void copyExportPrompt(rel, e.name);
                          }}
                        >
                          {onExportLargeFile ? (
                            "对话中导出"
                          ) : (
                            <>
                              <Copy size={12} aria-hidden />
                              复制导出指令
                            </>
                          )}
                        </Button>
                      </div>
                    )}
                    {e.type === "file" && (e.size ?? 0) <= FOLDER_DOWNLOAD_MAX_BYTES && (
                      <>
                        <span className="hidden shrink-0 text-caption tabular-nums text-faint sm:inline">
                          {formatBytes(e.size)}
                        </span>
                        {e.mtime != null && (
                          <TimeAgo value={e.mtime} className="hidden shrink-0 text-caption text-faint sm:inline" />
                        )}
                        <IconButton
                          size="sm"
                          aria-label={`下载 ${e.name}`}
                          disabled={busy === rel}
                          onClick={() => void download(e.name)}
                        >
                          <Download size={14} aria-hidden />
                        </IconButton>
                        <IconButton
                          size="sm"
                          aria-label={`把 ${e.name} 加入常用`}
                          disabled={busy === rel}
                          onClick={() => void pin(e.name)}
                        >
                          <Pin size={14} aria-hidden />
                        </IconButton>
                      </>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
          {listing.truncated && <p className="text-caption text-faint">只显示前 500 项。</p>}
        </>
      )}
    </Card>
  );
}
