import {
  ArrowLeft,
  Check,
  Code2,
  Copy,
  Download,
  ExternalLink,
  File,
  FileArchive,
  FileSpreadsheet,
  FileText,
  Film,
  FolderOpen,
  Image as ImageIcon,
  LayoutGrid,
  List,
  MessageSquareQuote,
  MoreHorizontal,
  Music,
  Pencil,
  Pin,
  RefreshCw,
  Search,
  Sparkles,
  Star,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { type ChangeEvent, type ReactElement, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, apiErrorMessage, fetchTextPreview } from "../../lib/api";
import { formatBytes, openInNewTab } from "../../lib/chat/download";
import type { AuthSession, ProjectAsset, Session } from "../../lib/types";
import { cn } from "../../lib/utils";
import { useFreshSignedUrl, useSignedDownload, useSignedSrc } from "../chat/media";
import { Markdown } from "../Markdown";
import {
  Alert,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  IconButton,
  ListSkeleton,
  Modal,
  Skeleton,
  Spinner,
  useConfirm,
  usePrompt,
  useToast,
} from "../ui";
import { WorkspaceShellHeader } from "../ui/WorkspaceShellHeader";

export interface LibraryWorkspaceViewProps {
  auth: AuthSession;
  sessions?: Pick<Session, "id" | "title">[];
  onOpenSession?: (sessionId: string) => void;
  onStartChatWithPrompt?: (prompt: string) => void;
  onBackToChat?: () => void;
  onOpenMobileNav?: () => void;
  sidebarCollapsed?: boolean;
  onExpandSidebar?: () => void;
  sessionUnreadCount?: number;
}

export type LibraryCategory =
  | "all"
  | "document"
  | "image"
  | "code"
  | "spreadsheet"
  | "media"
  | "other";

export type LibrarySourceFilter = "all" | "output" | "upload";
type ViewMode = "list" | "grid";

const CATEGORY_TABS: ReadonlyArray<{ id: LibraryCategory; label: string }> = [
  { id: "all", label: "全部" },
  { id: "document", label: "文档与 PDF" },
  { id: "image", label: "图片" },
  { id: "code", label: "代码与网页" },
  { id: "spreadsheet", label: "表格数据" },
  { id: "media", label: "音视频" },
  { id: "other", label: "其他" },
];

const SOURCE_OPTIONS: ReadonlyArray<{ id: LibrarySourceFilter; label: string }> = [
  { id: "all", label: "全部" },
  { id: "output", label: "会话产出" },
  { id: "upload", label: "手动上传" },
];

const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "gif", "webp", "svg", "avif", "bmp", "ico", "heic"]);
const MEDIA_EXTS = new Set(["mp4", "webm", "mov", "mkv", "avi", "m4v", "mp3", "wav", "ogg", "m4a", "flac", "aac"]);
const SPREADSHEET_EXTS = new Set(["csv", "tsv", "xls", "xlsx", "ods", "xlsm", "parquet"]);
const DOCUMENT_EXTS = new Set(["pdf", "doc", "docx", "md", "markdown", "txt", "rtf", "ppt", "pptx", "epub", "tex", "org"]);
const CODE_EXTS = new Set([
  "html",
  "htm",
  "css",
  "scss",
  "less",
  "js",
  "mjs",
  "cjs",
  "jsx",
  "ts",
  "tsx",
  "py",
  "go",
  "rs",
  "java",
  "kt",
  "swift",
  "c",
  "cpp",
  "cc",
  "h",
  "hpp",
  "sh",
  "bash",
  "zsh",
  "json",
  "yaml",
  "yml",
  "toml",
  "xml",
  "sql",
  "vue",
  "svelte",
  "astro",
  "dockerfile",
  "graphql",
]);

const MAX_TEXT_PREVIEW_BYTES = 200 * 1024;
const TEXT_PREVIEW_EXTS = new Set([
  "md",
  "markdown",
  "mdx",
  "txt",
  "log",
  "csv",
  "tsv",
  "json",
  "yaml",
  "yml",
  "toml",
  "xml",
  "sql",
  "ini",
  "env",
  "conf",
  "tex",
  "org",
  ...CODE_EXTS,
]);

function extractExtension(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? name;
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return "";
  return base.slice(dot + 1).toLowerCase();
}

function isPdfAsset(asset: Pick<ProjectAsset, "mime" | "name">): boolean {
  const mime = (asset.mime ?? "").toLowerCase().trim();
  return mime === "application/pdf" || extractExtension(asset.name) === "pdf";
}

function isMarkdownAsset(asset: Pick<ProjectAsset, "mime" | "name">): boolean {
  const mime = (asset.mime ?? "").toLowerCase().trim();
  const ext = extractExtension(asset.name);
  return mime === "text/markdown" || ext === "md" || ext === "markdown" || ext === "mdx";
}

function isTextPreviewableAsset(asset: Pick<ProjectAsset, "mime" | "name">): boolean {
  const mime = (asset.mime ?? "").toLowerCase().trim();
  const ext = extractExtension(asset.name);
  return (
    mime.startsWith("text/") ||
    mime === "application/json" ||
    mime === "application/javascript" ||
    mime === "application/typescript" ||
    mime === "application/xml" ||
    TEXT_PREVIEW_EXTS.has(ext)
  );
}

export function classifyAssetCategory(asset: Pick<ProjectAsset, "mime" | "name">): Exclude<LibraryCategory, "all"> {
  const mime = (asset.mime ?? "").toLowerCase().trim();
  const ext = extractExtension(asset.name);

  if (mime.startsWith("image/") || IMAGE_EXTS.has(ext)) return "image";
  if (mime.startsWith("video/") || mime.startsWith("audio/") || MEDIA_EXTS.has(ext)) return "media";
  if (
    mime === "text/csv" ||
    mime === "text/tab-separated-values" ||
    mime.includes("spreadsheet") ||
    mime.includes("ms-excel") ||
    SPREADSHEET_EXTS.has(ext)
  ) {
    return "spreadsheet";
  }
  if (
    mime === "text/html" ||
    mime === "text/css" ||
    mime === "application/json" ||
    mime === "application/javascript" ||
    mime === "text/javascript" ||
    mime === "application/typescript" ||
    mime === "application/xml" ||
    mime === "text/xml" ||
    mime === "text/x-python" ||
    CODE_EXTS.has(ext)
  ) {
    return "code";
  }
  if (
    mime === "application/pdf" ||
    mime === "text/markdown" ||
    mime === "text/plain" ||
    mime.includes("wordprocessingml") ||
    mime.includes("presentationml") ||
    mime.includes("msword") ||
    mime.includes("ms-powerpoint") ||
    DOCUMENT_EXTS.has(ext)
  ) {
    return "document";
  }
  return "other";
}

function normalizeTimestampMs(ts: number): number {
  if (!Number.isFinite(ts) || ts <= 0) return 0;
  return ts < 1_000_000_000_000 ? ts * 1000 : ts;
}

function startOfLocalDay(date: Date): number {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

export interface AssetDateGroup {
  key: string;
  label: string;
  items: ProjectAsset[];
}

export function groupAssetsByDate(assets: ProjectAsset[], now: Date = new Date()): AssetDateGroup[] {
  const todayStart = startOfLocalDay(now);
  const yesterdayStart = todayStart - 86_400_000;
  const currentYear = now.getFullYear();

  const sorted = [...assets].sort((a, b) => {
    const tA = normalizeTimestampMs(a.updatedAt || a.createdAt);
    const tB = normalizeTimestampMs(b.updatedAt || b.createdAt);
    return tB - tA;
  });

  const groups = new Map<string, AssetDateGroup>();

  for (const asset of sorted) {
    const ms = normalizeTimestampMs(asset.updatedAt || asset.createdAt);
    const d = new Date(ms || now.getTime());
    const dayStart = startOfLocalDay(d);
    let key: string;
    let label: string;
    if (dayStart >= todayStart) {
      key = "today";
      label = "今天";
    } else if (dayStart >= yesterdayStart) {
      key = "yesterday";
      label = "昨天";
    } else {
      key = `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
      label =
        d.getFullYear() === currentYear
          ? `${d.getMonth() + 1}月${d.getDate()}日`
          : `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`;
    }
    const existing = groups.get(key);
    if (existing) {
      existing.items.push(asset);
    } else {
      groups.set(key, { key, label, items: [asset] });
    }
  }

  return Array.from(groups.values());
}

function formatTimeHm(ts: number): string {
  const ms = normalizeTimestampMs(ts);
  if (!ms) return "";
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return "";
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

function resolveAssetSrc(asset: ProjectAsset): string | null {
  return asset.source === "output"
    ? asset.url || asset.containerPath
    : asset.containerPath || asset.url;
}

function buildQuotePrompt(asset: ProjectAsset): string {
  const location = asset.containerPath
    ? `（路径：${asset.containerPath}）`
    : asset.url
      ? `（链接：${asset.url}）`
      : "";
  return `请参考资料库中的文件「${asset.name}」${location}，帮我继续分析并处理：`;
}

function CategoryBadgeIcon({
  category,
  asset,
  size = 16,
}: {
  category: Exclude<LibraryCategory, "all">;
  asset: Pick<ProjectAsset, "mime" | "name">;
  size?: number;
}) {
  const ext = extractExtension(asset.name);
  const mime = (asset.mime ?? "").toLowerCase();

  const styleMap: Record<Exclude<LibraryCategory, "all">, string> = {
    document: "oc-icon-badge oc-icon-badge-danger",
    image: "oc-icon-badge oc-icon-badge-accent",
    code: "oc-icon-badge oc-icon-badge-info",
    spreadsheet: "oc-icon-badge oc-icon-badge-success",
    media: "oc-icon-badge oc-icon-badge-warning",
    other: "oc-icon-badge",
  };

  let icon: ReactElement;
  if (category === "image") {
    icon = <ImageIcon size={size} strokeWidth={1.8} />;
  } else if (category === "code") {
    icon = <Code2 size={size} strokeWidth={1.8} />;
  } else if (category === "spreadsheet") {
    icon = <FileSpreadsheet size={size} strokeWidth={1.8} />;
  } else if (category === "media") {
    icon =
      mime.startsWith("audio/") || ["mp3", "wav", "ogg", "m4a", "flac", "aac"].includes(ext) ? (
        <Music size={size} strokeWidth={1.8} />
      ) : (
        <Film size={size} strokeWidth={1.8} />
      );
  } else if (category === "document") {
    icon = <FileText size={size} strokeWidth={1.8} />;
  } else if (["zip", "tar", "gz", "tgz", "7z", "rar"].includes(ext) || mime.includes("zip")) {
    icon = <FileArchive size={size} strokeWidth={1.8} />;
  } else {
    icon = <File size={size} strokeWidth={1.8} />;
  }

  return (
    <span aria-hidden="true" className={cn("size-8 shrink-0 rounded-md", styleMap[category])}>
      {icon}
    </span>
  );
}

function LibraryCardPreview({
  asset,
  category,
  onPreview,
}: {
  asset: ProjectAsset;
  category: Exclude<LibraryCategory, "all">;
  onPreview: (asset: ProjectAsset, resolvedUrl: string | null) => void;
}) {
  const src = resolveAssetSrc(asset);
  const { url: signedUrl, onError } = useSignedSrc(category === "image" ? src : null);
  const [imgFailed, setImgFailed] = useState(false);
  const ext = (extractExtension(asset.name) || category).toUpperCase();

  useEffect(() => {
    setImgFailed(false);
  }, [signedUrl]);

  if (category === "image") {
    return (
      <button
        type="button"
        onClick={() => onPreview(asset, signedUrl)}
        className="group/preview relative flex aspect-[16/10] w-full items-center justify-center overflow-hidden bg-hover/70 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        aria-label={`预览图片 ${asset.name}`}
      >
        {signedUrl && !imgFailed ? (
          <img
            src={signedUrl}
            alt={asset.name}
            loading="lazy"
            onError={() => {
              setImgFailed(true);
              onError();
            }}
            className="h-full w-full object-cover transition-transform duration-300 group-hover/preview:scale-[1.03]"
          />
        ) : (
          <div className="flex flex-col items-center gap-1.5 text-faint">
            <ImageIcon size={22} strokeWidth={1.6} />
            <span className="font-mono text-micro uppercase">{ext}</span>
          </div>
        )}
        <span className="pointer-events-none absolute right-2 top-2 rounded-md bg-primary/80 px-1.5 py-0.5 font-mono text-micro font-medium text-primary-fg backdrop-blur-xs">
          {ext}
        </span>
      </button>
    );
  }

  return (
    <button
      type="button"
      onClick={() => onPreview(asset, null)}
      className="group/preview relative flex aspect-[16/10] w-full flex-col justify-between overflow-hidden bg-bg/75 p-3.5 text-left transition-colors hover:bg-hover/60 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      aria-label={`打开 ${asset.name}`}
    >
      <div className="flex items-center justify-between gap-2">
        <CategoryBadgeIcon category={category} asset={asset} size={15} />
        <span className="rounded-md border border-border bg-surface px-1.5 py-0.5 font-mono text-micro font-medium uppercase text-muted">
          {ext}
        </span>
      </div>

      {/* 精致文档 / 代码 / 表格微缩预览骨架 */}
      {category === "spreadsheet" ? (
        <div className="mt-2 grid grid-cols-3 gap-1 rounded-xl border border-border/70 bg-surface p-2">
          <span className="h-1.5 rounded-xs bg-success/40" />
          <span className="h-1.5 rounded-xs bg-success/25" />
          <span className="h-1.5 rounded-xs bg-success/25" />
          <span className="h-1.5 rounded-xs bg-border-strong/60" />
          <span className="h-1.5 rounded-xs bg-border-strong/40" />
          <span className="h-1.5 rounded-xs bg-border-strong/50" />
          <span className="h-1.5 rounded-xs bg-border-strong/40" />
          <span className="h-1.5 rounded-xs bg-border-strong/60" />
          <span className="h-1.5 rounded-xs bg-border-strong/35" />
        </div>
      ) : category === "code" ? (
        <div className="mt-2 space-y-1.5 rounded-xl border border-border/70 bg-code px-2.5 py-2 font-mono">
          <div className="flex items-center gap-1.5">
            <span className="h-1.5 w-8 rounded-xs bg-info/50" />
            <span className="h-1.5 w-14 rounded-xs bg-border-strong/60" />
          </div>
          <div className="flex items-center gap-1.5 pl-2.5">
            <span className="h-1.5 w-12 rounded-xs bg-border-strong/55" />
            <span className="h-1.5 w-9 rounded-xs bg-accent/40" />
          </div>
          <div className="flex items-center gap-1.5 pl-2.5">
            <span className="h-1.5 w-16 rounded-xs bg-border-strong/45" />
          </div>
        </div>
      ) : category === "media" ? (
        <div className="mt-2 flex items-center gap-2 rounded-xl border border-border/70 bg-surface px-2.5 py-2">
          <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-warning-soft text-warning">
            <svg viewBox="0 0 12 12" fill="currentColor" className="size-2.5 translate-x-[0.5px]" aria-hidden="true">
              <path d="M3 2.2a.6.6 0 0 1 .93-.5l5.4 3.8a.6.6 0 0 1 0 .99l-5.4 3.8A.6.6 0 0 1 3 9.8V2.2Z" />
            </svg>
          </span>
          <div className="flex-1 space-y-1">
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-hover">
              <div className="h-full w-2/5 rounded-full bg-warning/50" />
            </div>
            <div className="h-1 w-1/2 rounded-full bg-border-strong/50" />
          </div>
        </div>
      ) : (
        <div className="mt-2 space-y-1.5 rounded-xl border border-border/70 bg-surface px-2.5 py-2">
          <p className="line-clamp-2 text-micro leading-relaxed text-muted">
            {asset.excerpt?.trim() || "点击查看文件详情、下载或引用到新对话。"}
          </p>
          {!asset.excerpt?.trim() && (
            <div className="space-y-1 pt-0.5">
              <div className="h-1.5 w-4/5 rounded-full bg-border-strong/55" />
              <div className="h-1.5 w-3/5 rounded-full bg-border-strong/35" />
            </div>
          )}
        </div>
      )}
    </button>
  );
}

interface AssetActionProps {
  asset: ProjectAsset;
  category: Exclude<LibraryCategory, "all">;
  sessionTitle?: string;
  pinning: boolean;
  mutating?: boolean;
  onPreview: (asset: ProjectAsset, resolvedUrl?: string | null) => void;
  onCopyPath: (asset: ProjectAsset) => void;
  onQuoteInChat?: (asset: ProjectAsset) => void;
  onOpenSession?: (sessionId: string) => void;
  onTogglePin: (asset: ProjectAsset) => void;
  onRename: (asset: ProjectAsset) => void;
  onDelete: (asset: ProjectAsset) => void;
}

function LibraryListRow({
  asset,
  category,
  sessionTitle,
  pinning,
  mutating = false,
  onPreview,
  onCopyPath,
  onQuoteInChat,
  onOpenSession,
  onTogglePin,
  onRename,
  onDelete,
}: AssetActionProps) {
  const src = resolveAssetSrc(asset);
  const { state, start, cancel } = useSignedDownload(src, asset.name);
  const timeLabel = formatTimeHm(asset.updatedAt || asset.createdAt);
  const sizeLabel = formatBytes(asset.sizeBytes);
  const sourceLabel = asset.source === "upload" ? "手动上传" : "会话产出";
  const pathValue = asset.containerPath || asset.url;

  return (
    <li
      data-testid="library-list-row"
      data-asset-id={asset.id}
      className="group flex items-center justify-between gap-3 border-b border-border/60 py-3 transition-colors last:border-b-0 hover:bg-hover/40 sm:rounded-md sm:border-b-0 sm:px-2 sm:hover:bg-hover/55"
    >
      <div className="flex min-w-0 flex-1 items-center gap-3">
        <button
          type="button"
          onClick={() => onPreview(asset)}
          className="shrink-0 rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring"
          aria-label={`预览 ${asset.name}`}
        >
          <CategoryBadgeIcon category={category} asset={asset} />
        </button>

        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => onPreview(asset)}
              className="truncate rounded text-left text-body font-medium text-fg hover:underline outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {asset.name}
            </button>
            {asset.pinned && (
              <span
                className="inline-flex shrink-0 items-center gap-0.5 rounded-full bg-warning-soft px-1.5 py-0.5 text-micro font-medium text-warning"
                title="已置顶为常用资料"
              >
                <Star size={10} className="fill-current" aria-hidden="true" />
                常用
              </span>
            )}
          </div>
          <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-caption text-faint">
            <span>{sourceLabel}</span>
            {sizeLabel && (
              <>
                <span aria-hidden="true">·</span>
                <span className="tabular-nums">{sizeLabel}</span>
              </>
            )}
            {asset.sessionId && sessionTitle && (
              <>
                <span aria-hidden="true">·</span>
                {onOpenSession ? (
                  <button
                    type="button"
                    onClick={() => onOpenSession(asset.sessionId!)}
                    className="max-w-[220px] truncate rounded text-left text-muted hover:text-accent hover:underline outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    {sessionTitle}
                  </button>
                ) : (
                  <span className="max-w-[220px] truncate">{sessionTitle}</span>
                )}
              </>
            )}
            {!sessionTitle && asset.excerpt && (
              <>
                <span aria-hidden="true">·</span>
                <span className="max-w-[260px] truncate">{asset.excerpt}</span>
              </>
            )}
          </div>
        </div>
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
        {/* 桌面悬停 / 聚焦快捷动作条 */}
        <div className="hidden items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 sm:flex">
          {onQuoteInChat && (
            <IconButton
              aria-label={`在对话中引用 ${asset.name}`}
              title="在对话中引用"
              variant="ghost"
              size="sm"
              shape="square"
              onClick={() => onQuoteInChat(asset)}
            >
              <MessageSquareQuote size={14} />
            </IconButton>
          )}
          {src && (
            <IconButton
              aria-label={state.phase === "downloading" ? "取消下载" : `下载 ${asset.name}`}
              title={state.phase === "downloading" ? "取消下载" : "下载"}
              variant="ghost"
              size="sm"
              shape="square"
              onClick={() => (state.phase === "downloading" ? cancel() : void start())}
            >
              {state.phase === "downloading" ? <Spinner size={13} /> : <Download size={14} />}
            </IconButton>
          )}
          {pathValue && (
            <IconButton
              aria-label={`复制路径 ${asset.name}`}
              title="复制路径"
              variant="ghost"
              size="sm"
              shape="square"
              onClick={() => onCopyPath(asset)}
            >
              <Copy size={14} />
            </IconButton>
          )}
          <IconButton
            aria-label={asset.pinned ? `取消置顶 ${asset.name}` : `置顶常用 ${asset.name}`}
            title={asset.pinned ? "取消置顶" : "置顶常用"}
            variant="ghost"
            size="sm"
            shape="square"
            disabled={pinning}
            onClick={() => onTogglePin(asset)}
            className={asset.pinned ? "text-warning" : undefined}
          >
            <Star size={14} className={asset.pinned ? "fill-current" : undefined} />
          </IconButton>
        </div>

        {timeLabel && (
          <span className="min-w-[42px] text-right text-caption tabular-nums text-faint">
            {timeLabel}
          </span>
        )}

        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <IconButton
              aria-label={`${asset.name} 更多操作`}
              variant="ghost"
              size="sm"
              shape="square"
            >
              <MoreHorizontal size={15} />
            </IconButton>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-48">
            <DropdownMenuItem disabled={!src} onSelect={() => onPreview(asset)}>
              <ExternalLink size={14} className="mr-2 text-muted" />
              预览 / 打开
            </DropdownMenuItem>
            <DropdownMenuItem disabled={!src} onSelect={() => void start()}>
              <Download size={14} className="mr-2 text-muted" />
              下载文件
            </DropdownMenuItem>
            <DropdownMenuItem disabled={!pathValue} onSelect={() => onCopyPath(asset)}>
              <Copy size={14} className="mr-2 text-muted" />
              复制路径
            </DropdownMenuItem>
            {onQuoteInChat && (
              <DropdownMenuItem onSelect={() => onQuoteInChat(asset)}>
                <MessageSquareQuote size={14} className="mr-2 text-muted" />
                在对话中引用
              </DropdownMenuItem>
            )}
            {asset.sessionId && onOpenSession && (
              <DropdownMenuItem onSelect={() => onOpenSession(asset.sessionId!)}>
                <FolderOpen size={14} className="mr-2 text-muted" />
                定位原会话
              </DropdownMenuItem>
            )}
            <DropdownMenuSeparator />
            <DropdownMenuItem disabled={pinning} onSelect={() => onTogglePin(asset)}>
              <Pin size={14} className="mr-2 text-muted" />
              {asset.pinned ? "取消置顶常用" : "置顶常用"}
            </DropdownMenuItem>
            <DropdownMenuItem disabled={mutating} onSelect={() => onRename(asset)}>
              <Pencil size={14} className="mr-2 text-muted" />
              重命名
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem destructive disabled={mutating} onSelect={() => onDelete(asset)}>
              <Trash2 size={14} className="mr-2" />
              删除文件
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </li>
  );
}

function LibraryGridCard({
  asset,
  category,
  sessionTitle,
  pinning,
  mutating = false,
  onPreview,
  onCopyPath,
  onQuoteInChat,
  onOpenSession,
  onTogglePin,
  onRename,
  onDelete,
}: AssetActionProps) {
  const src = resolveAssetSrc(asset);
  const { state, start, cancel } = useSignedDownload(src, asset.name);
  const sizeLabel = formatBytes(asset.sizeBytes);
  const sourceLabel = asset.source === "upload" ? "手动上传" : "会话产出";
  const pathValue = asset.containerPath || asset.url;

  return (
    <article
      data-testid="library-grid-card"
      data-asset-id={asset.id}
      className="oc-surface-card oc-surface-card-hover group flex flex-col overflow-hidden rounded-2xl"
    >
      <LibraryCardPreview asset={asset} category={category} onPreview={onPreview} />

      <div className="flex flex-1 flex-col justify-between gap-2 p-3.5">
        <div className="min-w-0">
          <div className="flex items-start justify-between gap-1.5">
            <p className="truncate text-body font-medium text-fg" title={asset.name}>
              {asset.name}
            </p>
            {asset.pinned && (
              <Star
                size={13}
                className="mt-0.5 shrink-0 fill-current text-warning"
                aria-label="常用文件"
              />
            )}
          </div>
          <p className="mt-0.5 truncate text-caption text-faint">
            {sourceLabel}
            {sizeLabel ? ` · ${sizeLabel}` : ""}
            {sessionTitle ? ` · ${sessionTitle}` : ""}
          </p>
        </div>

        <div className="flex items-center justify-between gap-1 border-t border-border/50 pt-2">
          <div className="flex items-center gap-0.5">
            {onQuoteInChat && (
              <IconButton
                aria-label={`在对话中引用 ${asset.name}`}
                title="在对话中引用"
                variant="ghost"
                size="sm"
                shape="square"
                onClick={() => onQuoteInChat(asset)}
              >
                <MessageSquareQuote size={13} />
              </IconButton>
            )}
            {src && (
              <IconButton
                aria-label={state.phase === "downloading" ? "取消下载" : `下载 ${asset.name}`}
                title={state.phase === "downloading" ? "取消下载" : "下载"}
                variant="ghost"
                size="sm"
                shape="square"
                onClick={() => (state.phase === "downloading" ? cancel() : void start())}
              >
                {state.phase === "downloading" ? <Spinner size={12} /> : <Download size={13} />}
              </IconButton>
            )}
            {pathValue && (
              <IconButton
                aria-label={`复制路径 ${asset.name}`}
                title="复制路径"
                variant="ghost"
                size="sm"
                shape="square"
                onClick={() => onCopyPath(asset)}
              >
                <Copy size={13} />
              </IconButton>
            )}
          </div>

          <div className="flex items-center gap-0.5">
            {asset.sessionId && onOpenSession && (
              <IconButton
                aria-label={`定位原会话 ${asset.name}`}
                title="定位原会话"
                variant="ghost"
                size="sm"
                shape="square"
                onClick={() => onOpenSession(asset.sessionId!)}
              >
                <FolderOpen size={13} />
              </IconButton>
            )}
            <IconButton
              aria-label={asset.pinned ? `取消置顶 ${asset.name}` : `置顶常用 ${asset.name}`}
              title={asset.pinned ? "取消置顶" : "置顶常用"}
              variant="ghost"
              size="sm"
              shape="square"
              disabled={pinning}
              onClick={() => onTogglePin(asset)}
              className={asset.pinned ? "text-warning" : undefined}
            >
              <Star size={13} className={asset.pinned ? "fill-current" : undefined} />
            </IconButton>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <IconButton
                  aria-label={`${asset.name} 更多操作`}
                  title="更多操作"
                  variant="ghost"
                  size="sm"
                  shape="square"
                >
                  <MoreHorizontal size={14} />
                </IconButton>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-44">
                <DropdownMenuItem onSelect={() => onPreview(asset)}>
                  <ExternalLink size={14} className="mr-2 text-muted" />
                  预览 / 打开
                </DropdownMenuItem>
                <DropdownMenuItem disabled={mutating} onSelect={() => onRename(asset)}>
                  <Pencil size={14} className="mr-2 text-muted" />
                  重命名
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem destructive disabled={mutating} onSelect={() => onDelete(asset)}>
                  <Trash2 size={14} className="mr-2" />
                  删除文件
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </div>
      </div>
    </article>
  );
}

function AssetPreviewModal({
  asset,
  initialUrl,
  mutating = false,
  onClose,
  onQuoteInChat,
  onCopyPath,
  onRename,
  onDelete,
}: {
  asset: ProjectAsset | null;
  initialUrl: string | null;
  mutating?: boolean;
  onClose: () => void;
  onQuoteInChat?: (asset: ProjectAsset) => void;
  onCopyPath: (asset: ProjectAsset) => void;
  onRename?: (asset: ProjectAsset) => void;
  onDelete?: (asset: ProjectAsset) => void;
}) {
  const toast = useToast();
  const src = asset ? resolveAssetSrc(asset) : null;
  const { url: signedUrl } = useSignedSrc(src);
  const { get } = useFreshSignedUrl(src);
  const { state, start } = useSignedDownload(src, asset?.name ?? "file");
  const displayUrl = initialUrl || signedUrl;
  const category = asset ? classifyAssetCategory(asset) : "other";
  const isPdf = asset ? isPdfAsset(asset) : false;
  const isMd = asset ? isMarkdownAsset(asset) : false;
  const canPreviewText = Boolean(asset && category !== "image" && !isPdf && isTextPreviewableAsset(asset));
  const extLabel = asset ? (extractExtension(asset.name) || category).toUpperCase() : "FILE";

  const [textLoading, setTextLoading] = useState(false);
  const [textContent, setTextContent] = useState<string | null>(null);
  const [textTruncated, setTextTruncated] = useState(false);
  const [textError, setTextError] = useState<string | null>(null);
  const [copiedContent, setCopiedContent] = useState(false);

  useEffect(() => {
    setTextContent(null);
    setTextTruncated(false);
    setTextError(null);
    setCopiedContent(false);

    if (!asset || !canPreviewText || !displayUrl) {
      setTextLoading(false);
      return;
    }

    const ac = new AbortController();
    setTextLoading(true);

    void fetchTextPreview(displayUrl, ac.signal)
      .then((raw) => {
        if (ac.signal.aborted) return;
        if (raw.length > MAX_TEXT_PREVIEW_BYTES) {
          setTextContent(raw.slice(0, MAX_TEXT_PREVIEW_BYTES));
          setTextTruncated(true);
        } else {
          setTextContent(raw);
          setTextTruncated(false);
        }
      })
      .catch((err) => {
        if (ac.signal.aborted) return;
        setTextError(apiErrorMessage(err, "加载文本预览失败"));
      })
      .finally(() => {
        if (!ac.signal.aborted) setTextLoading(false);
      });

    return () => ac.abort();
  }, [asset, canPreviewText, displayUrl]);

  const handleOpenNewTab = async () => {
    const resolved = (await get()) || displayUrl;
    if (resolved) openInNewTab(resolved);
  };

  const handleCopyPreviewText = async () => {
    if (!textContent) return;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(textContent);
      }
      setCopiedContent(true);
      toast("已复制预览内容", "success");
      setTimeout(() => setCopiedContent(false), 1800);
    } catch {
      toast("复制失败", "error");
    }
  };

  return (
    <Modal
      open={Boolean(asset)}
      onOpenChange={(open) => !open && onClose()}
      title={asset?.name ?? "文件预览"}
      size="lg"
    >
      {asset && (
        <div className="space-y-4">
          {category === "image" && displayUrl ? (
            <div className="flex max-h-[60vh] items-center justify-center overflow-hidden rounded-xl border border-border bg-bg p-2">
              <img
                src={displayUrl}
                alt={asset.name}
                className="max-h-[56vh] max-w-full rounded-md object-contain"
              />
            </div>
          ) : isPdf && displayUrl ? (
            <div className="space-y-2">
              <iframe
                data-testid="asset-pdf-preview"
                src={displayUrl}
                title={`PDF 预览：${asset.name}`}
                className="h-[60vh] w-full rounded-xl border border-border bg-surface"
              />
              <p className="text-caption text-faint">
                若当前浏览器未启用内置 PDF 阅读器，可点击下方「新标签打开」或「下载」查看完整文档。
              </p>
            </div>
          ) : canPreviewText && displayUrl && (textLoading || textContent !== null) ? (
            <div className="space-y-2.5">
              {textTruncated && (
                <div
                  data-testid="asset-preview-truncated-notice"
                  className="rounded-xl border border-warning/30 bg-warning-soft/70 px-3.5 py-2 text-caption text-warning"
                >
                  文件较大，当前仅在线展示前 200 KB 内容；如需查看完整内容请下载文件。
                </div>
              )}
              {textLoading ? (
                <div data-testid="asset-preview-loading" className="space-y-2 rounded-xl border border-border bg-surface p-4">
                  <Skeleton className="h-4 w-2/3 rounded-md" />
                  <Skeleton className="h-4 w-full rounded-md" />
                  <Skeleton className="h-4 w-5/6 rounded-md" />
                  <Skeleton className="h-32 w-full rounded-xl" />
                </div>
              ) : isMd ? (
                <div
                  data-testid="asset-markdown-preview"
                  className="max-h-[56vh] overflow-y-auto rounded-xl border border-border bg-surface p-4 text-body text-fg"
                >
                  <Markdown readOnly autoDetectCode={false}>
                    {textContent || "（空文档）"}
                  </Markdown>
                </div>
              ) : (
                <div
                  data-testid="asset-text-preview"
                  className="overflow-hidden rounded-xl border border-border bg-code"
                >
                  <div className="flex items-center justify-between gap-2 border-b border-border/75 px-3.5 py-2">
                    <div className="flex min-w-0 items-center gap-2">
                      <span className="truncate font-mono text-caption font-medium text-fg">
                        {asset.name}
                      </span>
                      <span className="shrink-0 rounded-md bg-hover px-1.5 py-0.5 font-mono text-micro font-medium text-muted">
                        {extLabel}
                      </span>
                    </div>
                    <IconButton
                      size="sm"
                      shape="square"
                      aria-label="复制预览内容"
                      title="复制预览内容"
                      onClick={() => void handleCopyPreviewText()}
                      className="size-7 shrink-0 text-muted hover:text-fg"
                    >
                      {copiedContent ? <Check size={13} className="text-success" /> : <Copy size={13} />}
                    </IconButton>
                  </div>
                  <pre className="max-h-[52vh] overflow-auto px-4 py-3.5 font-mono text-meta leading-relaxed text-fg">
                    <code>{textContent || "（空文件）"}</code>
                  </pre>
                </div>
              )}
            </div>
          ) : (
            <div className="oc-surface-recessed space-y-2 rounded-xl p-4">
              <div className="flex items-center gap-3">
                <CategoryBadgeIcon category={category} asset={asset} size={18} />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-section font-semibold text-fg">{asset.name}</p>
                  <p className="text-caption text-muted">
                    {asset.source === "upload" ? "手动上传" : "会话产出"}
                    {asset.sizeBytes != null ? ` · ${formatBytes(asset.sizeBytes)}` : ""}
                    {asset.mime ? ` · ${asset.mime}` : ""}
                  </p>
                </div>
              </div>
              {textError && (
                <p className="text-caption text-muted">
                  在线内容预览暂不可用，可点击下方「新标签打开」或「下载」查看完整文件。
                </p>
              )}
              {asset.containerPath && (
                <p className="break-all rounded-lg bg-surface px-3 py-2 font-mono text-caption text-muted">
                  {asset.containerPath}
                </p>
              )}
              {asset.excerpt && (
                <p className="whitespace-pre-wrap text-body text-fg/90">{asset.excerpt}</p>
              )}
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-3">
            <div className="flex flex-wrap items-center gap-1.5">
              {onRename && (
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={mutating}
                  onClick={() => onRename(asset)}
                  className="focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
                >
                  <Pencil size={14} className="mr-1.5" />
                  重命名
                </Button>
              )}
              {onDelete && (
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={mutating}
                  onClick={() => onDelete(asset)}
                  className="text-danger hover:bg-danger-soft hover:text-danger focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
                >
                  <Trash2 size={14} className="mr-1.5" />
                  删除
                </Button>
              )}
            </div>

            <div className="flex flex-wrap items-center justify-end gap-2">
              {(asset.containerPath || asset.url) && (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => onCopyPath(asset)}
                  className="focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
                >
                  <Copy size={14} className="mr-1.5" />
                  复制路径
                </Button>
              )}
              {onQuoteInChat && (
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    onQuoteInChat(asset);
                    onClose();
                  }}
                  className="focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
                >
                  <MessageSquareQuote size={14} className="mr-1.5" />
                  在对话中引用
                </Button>
              )}
              {src && (
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => void handleOpenNewTab()}
                  className="focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
                >
                  <ExternalLink size={14} className="mr-1.5" />
                  新标签打开
                </Button>
              )}
              {src && (
                <Button
                  variant="primary"
                  size="sm"
                  disabled={state.phase === "downloading"}
                  onClick={() => void start()}
                  className="focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
                >
                  {state.phase === "downloading" ? (
                    <Spinner size={14} className="mr-1.5" />
                  ) : (
                    <Download size={14} className="mr-1.5" />
                  )}
                  下载
                </Button>
              )}
            </div>
          </div>
        </div>
      )}
    </Modal>
  );
}

export function LibraryWorkspaceView({
  auth,
  sessions,
  onOpenSession,
  onStartChatWithPrompt,
  onBackToChat,
  onOpenMobileNav,
  sidebarCollapsed,
  onExpandSidebar,
  sessionUnreadCount,
}: LibraryWorkspaceViewProps): ReactElement {
  const toast = useToast();
  const [confirm, confirmEl] = useConfirm();
  const [promptText, promptEl] = usePrompt();
  const uploadInputRef = useRef<HTMLInputElement>(null);

  const [accessGen, setAccessGen] = useState(() => auth.getAccessGeneration());
  useEffect(
    () => auth.subscribeAccessGeneration(() => setAccessGen(auth.getAccessGeneration())),
    [auth],
  );
  const authIdentityKey = `${accessGen}:${auth.snapshot().epoch}`;
  const authIdentityRef = useRef(authIdentityKey);
  authIdentityRef.current = authIdentityKey;

  const [assets, setAssets] = useState<ProjectAsset[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [query, setQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [sourceFilter, setSourceFilter] = useState<LibrarySourceFilter>("all");
  const [categoryFilter, setCategoryFilter] = useState<LibraryCategory>("all");
  const [viewMode, setViewMode] = useState<ViewMode>("list");
  const [pinningIds, setPinningIds] = useState<Set<string>>(() => new Set());
  const [mutatingIds, setMutatingIds] = useState<Set<string>>(() => new Set());
  const [previewTarget, setPreviewTarget] = useState<{
    asset: ProjectAsset;
    url: string | null;
  } | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);

  // 搜索输入轻微防抖（清空时立即生效，首屏直接拉取）
  useEffect(() => {
    const trimmed = query.trim();
    if (!trimmed) {
      setDebouncedQuery("");
      return;
    }
    const timer = setTimeout(() => setDebouncedQuery(trimmed), 140);
    return () => clearTimeout(timer);
  }, [query]);

  // 拉取全局资料库（不传 projectId）
  useEffect(() => {
    const reqIdentity = authIdentityRef.current;
    const ac = new AbortController();
    setLoading(true);
    setError(null);

    void api
      .searchProjectAssets(auth, debouncedQuery, {
        source: sourceFilter === "all" ? undefined : sourceFilter,
        limit: 100,
        signal: ac.signal,
      })
      .then((list) => {
        if (ac.signal.aborted || authIdentityRef.current !== reqIdentity) return;
        setAssets(list);
      })
      .catch((err) => {
        if (ac.signal.aborted || authIdentityRef.current !== reqIdentity) return;
        setError(apiErrorMessage(err, "加载资料库文件失败"));
      })
      .finally(() => {
        if (!ac.signal.aborted && authIdentityRef.current === reqIdentity) {
          setLoading(false);
        }
      });

    return () => ac.abort();
  }, [auth, authIdentityKey, debouncedQuery, sourceFilter, reloadNonce]);

  const sessionTitleMap = useMemo(
    () => new Map((sessions ?? []).map((s) => [s.id, s.title])),
    [sessions],
  );

  const categoryCounts = useMemo(() => {
    const counts: Record<LibraryCategory, number> = {
      all: assets.length,
      document: 0,
      image: 0,
      code: 0,
      spreadsheet: 0,
      media: 0,
      other: 0,
    };
    for (const asset of assets) {
      counts[classifyAssetCategory(asset)] += 1;
    }
    return counts;
  }, [assets]);

  const filteredAssets = useMemo(() => {
    if (categoryFilter === "all") return assets;
    return assets.filter((asset) => classifyAssetCategory(asset) === categoryFilter);
  }, [assets, categoryFilter]);

  const dateGroups = useMemo(() => groupAssetsByDate(filteredAssets), [filteredAssets]);

  const handleCopyPath = useCallback(
    async (asset: ProjectAsset) => {
      const text = asset.containerPath || asset.url || asset.name;
      try {
        if (navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(text);
        }
        setCopiedId(asset.id);
        toast("已复制文件路径", "success");
        setTimeout(() => {
          setCopiedId((cur) => (cur === asset.id ? null : cur));
        }, 1800);
      } catch {
        toast("复制失败，请手动选择路径", "error");
      }
    },
    [toast],
  );

  const handleQuoteInChat = useCallback(
    (asset: ProjectAsset) => {
      onStartChatWithPrompt?.(buildQuotePrompt(asset));
    },
    [onStartChatWithPrompt],
  );

  const handleTogglePin = useCallback(
    async (asset: ProjectAsset) => {
      const nextPinned = !asset.pinned;
      setPinningIds((prev) => new Set(prev).add(asset.id));
      setAssets((cur) =>
        cur.map((item) => (item.id === asset.id ? { ...item, pinned: nextPinned } : item)),
      );
      try {
        const updated = await api.patchProjectAsset(auth, asset.id, { pinned: nextPinned });
        setAssets((cur) => cur.map((item) => (item.id === asset.id ? updated : item)));
        toast(nextPinned ? "已置顶为常用文件" : "已取消常用置顶", "success");
      } catch (err) {
        setAssets((cur) =>
          cur.map((item) => (item.id === asset.id ? { ...item, pinned: asset.pinned } : item)),
        );
        toast(apiErrorMessage(err, "更新置顶状态失败"), "error");
      } finally {
        setPinningIds((prev) => {
          const next = new Set(prev);
          next.delete(asset.id);
          return next;
        });
      }
    },
    [auth, toast],
  );

  const handleUploadInputChange = useCallback(
    async (e: ChangeEvent<HTMLInputElement>) => {
      const files = Array.from(e.target.files ?? []);
      e.target.value = "";
      if (files.length === 0 || uploading) return;

      const reqIdentity = authIdentityRef.current;
      setUploading(true);
      setError(null);
      let successCount = 0;
      let lastUploadedName = "";
      let firstError: string | null = null;

      try {
        for (const file of files) {
          try {
            const uploaded = await api.uploadFile(auth, file);
            if (authIdentityRef.current !== reqIdentity) return;
            await api.createProjectAsset(auth, {
              projectId: null,
              source: "upload",
              name: file.name,
              url: uploaded.url,
              mime: uploaded.mimeType || file.type || undefined,
              size: uploaded.size ?? file.size,
              digest: uploaded.digest,
            });
            successCount += 1;
            lastUploadedName = file.name;
          } catch (err) {
            if (!firstError) {
              firstError = apiErrorMessage(err, `上传「${file.name}」失败`);
            }
          }
        }

        if (authIdentityRef.current !== reqIdentity) return;
        if (successCount > 0) {
          setReloadNonce((n) => n + 1);
          toast(
            successCount === 1
              ? `已上传「${lastUploadedName}」`
              : `已上传 ${successCount} 个参考资料`,
            "success",
          );
        }
        if (firstError) {
          setError(firstError);
          toast(firstError, "error");
        }
      } finally {
        if (authIdentityRef.current === reqIdentity) {
          setUploading(false);
        }
      }
    },
    [auth, toast, uploading],
  );

  const handleRename = useCallback(
    async (asset: ProjectAsset) => {
      const nextName = await promptText({
        title: "重命名文件",
        initial: asset.name,
        placeholder: "请输入新的文件名称",
        confirmText: "保存",
        maxLength: 180,
      });
      if (!nextName || nextName === asset.name) return;

      setMutatingIds((prev) => new Set(prev).add(asset.id));
      try {
        const updated = await api.patchProjectAsset(auth, asset.id, { name: nextName });
        setAssets((cur) => cur.map((item) => (item.id === asset.id ? updated : item)));
        setPreviewTarget((cur) =>
          cur && cur.asset.id === asset.id ? { ...cur, asset: updated } : cur,
        );
        toast(`已重命名为「${updated.name}」`, "success");
      } catch (err) {
        toast(apiErrorMessage(err, "重命名文件失败"), "error");
      } finally {
        setMutatingIds((prev) => {
          const next = new Set(prev);
          next.delete(asset.id);
          return next;
        });
      }
    },
    [auth, promptText, toast],
  );

  const handleDelete = useCallback(
    async (asset: ProjectAsset) => {
      const choice = await confirm({
        title: `删除文件「${asset.name}」？`,
        body: "删除后将从资料库移除，此操作不可撤销。",
        confirmText: "删除",
        danger: true,
      });
      if (choice !== true) return;

      setMutatingIds((prev) => new Set(prev).add(asset.id));
      try {
        await api.deleteProjectAsset(auth, asset.id);
        setAssets((cur) => cur.filter((item) => item.id !== asset.id));
        setPreviewTarget((cur) => (cur && cur.asset.id === asset.id ? null : cur));
        toast(`已删除「${asset.name}」`, "success");
      } catch (err) {
        toast(apiErrorMessage(err, "删除文件失败"), "error");
      } finally {
        setMutatingIds((prev) => {
          const next = new Set(prev);
          next.delete(asset.id);
          return next;
        });
      }
    },
    [auth, confirm, toast],
  );

  const hasActiveFilter = Boolean(query.trim()) || sourceFilter !== "all" || categoryFilter !== "all";
  const clearAllFilters = () => {
    setQuery("");
    setDebouncedQuery("");
    setSourceFilter("all");
    setCategoryFilter("all");
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto bg-bg">
      {(onOpenMobileNav || (sidebarCollapsed && onExpandSidebar)) && (
        <WorkspaceShellHeader
          onOpenMobileNav={onOpenMobileNav}
          sidebarCollapsed={sidebarCollapsed}
          onExpandSidebar={onExpandSidebar}
          sessionUnreadCount={sessionUnreadCount}
          className={cn(!(sidebarCollapsed && onExpandSidebar) && "md:hidden")}
        >
          <span className="text-section font-semibold text-fg md:hidden">资料库</span>
        </WorkspaceShellHeader>
      )}

      <div className="mx-auto flex w-full max-w-5xl flex-1 flex-col gap-5 px-4 py-6 sm:px-8 sm:py-7">
        {/* 统一页头骨架：左徽标+标题+计数；右搜索框+来源筛选+视图切换+上传入口 */}
        <header className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            {onBackToChat && (
              <IconButton
                aria-label="返回对话"
                title="返回对话"
                variant="ghost"
                size="sm"
                shape="square"
                onClick={onBackToChat}
              >
                <ArrowLeft size={16} />
              </IconButton>
            )}
            <span
              className="oc-icon-badge oc-icon-badge-accent size-9 shrink-0 rounded-xl sm:size-10"
              aria-hidden="true"
            >
              <FolderOpen size={19} strokeWidth={1.75} />
            </span>
            <div>
              <div className="flex items-center gap-2">
                <h1 className="text-xl font-semibold tracking-tight text-fg sm:text-2xl">资料库</h1>
                <span
                  data-testid="library-total-badge"
                  className="inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-hover px-2 text-caption font-medium tabular-nums text-muted"
                >
                  {filteredAssets.length}
                </span>
                {copiedId && (
                  <span className="inline-flex items-center gap-1 text-caption text-success">
                    <Check size={12} aria-hidden="true" />
                    已复制
                  </span>
                )}
              </div>
              <p className="text-caption text-muted">会话产出与手动上传参考资料统一归档</p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <input
              ref={uploadInputRef}
              type="file"
              multiple
              data-testid="library-upload-input"
              aria-label="选择上传文件"
              className="hidden"
              onChange={(e) => void handleUploadInputChange(e)}
            />

            {/* 统一 h-9 rounded-xl 搜索框 */}
            <label className="relative w-full sm:w-[220px]">
              <Search
                size={14}
                className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-faint"
                aria-hidden="true"
              />
              <input
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="搜索文件…"
                aria-label="搜索文件"
                className="oc-field-control h-9 w-full rounded-xl border border-border-control pl-8 pr-7 text-base text-fg placeholder:text-faint outline-none transition-colors focus:border-accent focus-visible:ring-2 focus-visible:ring-ring md:text-sm [@media(hover:none)]:min-h-11"
              />
              {query && (
                <button
                  type="button"
                  aria-label="清空搜索"
                  onClick={() => {
                    setQuery("");
                    setDebouncedQuery("");
                  }}
                  className="absolute right-2 top-1/2 -translate-y-1/2 rounded-md p-0.5 text-faint hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <X size={13} />
                </button>
              )}
            </label>

            {/* 来源过滤 */}
            <div
              role="group"
              aria-label="文件来源筛选"
              className="oc-surface-recessed inline-flex h-9 items-center rounded-xl p-0.5 [@media(hover:none)]:min-h-11"
            >
              {SOURCE_OPTIONS.map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  aria-pressed={sourceFilter === opt.id}
                  onClick={() => setSourceFilter(opt.id)}
                  className={cn(
                    "h-full rounded-lg px-2.5 text-meta transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    sourceFilter === opt.id
                      ? "oc-segmented-thumb font-medium text-fg"
                      : "text-muted hover:text-fg",
                  )}
                >
                  {opt.label}
                </button>
              ))}
            </div>

            {/* 列表 / 网格视图切换器 */}
            <div
              role="group"
              aria-label="视图切换"
              className="oc-surface-recessed inline-flex h-9 items-center rounded-xl p-0.5 [@media(hover:none)]:min-h-11"
            >
              <button
                type="button"
                aria-label="网格视图"
                aria-pressed={viewMode === "grid"}
                onClick={() => setViewMode("grid")}
                className={cn(
                  "inline-flex h-full items-center justify-center rounded-lg px-2.5 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  viewMode === "grid"
                    ? "oc-segmented-thumb text-fg"
                    : "text-muted hover:text-fg",
                )}
              >
                <LayoutGrid size={14} />
              </button>
              <button
                type="button"
                aria-label="列表视图"
                aria-pressed={viewMode === "list"}
                onClick={() => setViewMode("list")}
                className={cn(
                  "inline-flex h-full items-center justify-center rounded-lg px-2.5 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  viewMode === "list"
                    ? "oc-segmented-thumb text-fg"
                    : "text-muted hover:text-fg",
                )}
              >
                <List size={14} />
              </button>
            </div>

            {/* 上传参考资料入口 */}
            <Button
              variant="primary"
              size="sm"
              disabled={uploading}
              onClick={() => uploadInputRef.current?.click()}
              className="h-9 rounded-xl px-3.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
            >
              {uploading ? (
                <Spinner size={14} className="mr-1.5" />
              ) : (
                <Upload size={14} className="mr-1.5" aria-hidden="true" />
              )}
              {uploading ? "上传中…" : "上传文件"}
            </Button>
          </div>
        </header>

        {/* 分类筛选胶囊栏 */}
        <nav
          aria-label="文件分类筛选"
          className="-mx-1 flex items-center gap-1.5 overflow-x-auto px-1 pb-1"
        >
          {CATEGORY_TABS.map((tab) => {
            const active = categoryFilter === tab.id;
            const count = categoryCounts[tab.id];
            return (
              <button
                key={tab.id}
                type="button"
                aria-pressed={active}
                onClick={() => setCategoryFilter(tab.id)}
                className={cn(
                  "inline-flex h-9 shrink-0 items-center gap-1.5 rounded-xl px-3 text-meta transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11",
                  active
                    ? "bg-active font-medium text-fg"
                    : "text-muted hover:bg-hover hover:text-fg",
                )}
              >
                <span>{tab.label}</span>
                {tab.id !== "all" && count > 0 && (
                  <span className="text-caption tabular-nums text-faint">{count}</span>
                )}
              </button>
            );
          })}
        </nav>

        {/* 错误提示 */}
        {error && (
          <Alert tone="danger">
            <div className="flex items-center justify-between gap-3">
              <span>{error}</span>
              <Button
                size="sm"
                variant="secondary"
                onClick={() => setReloadNonce((n) => n + 1)}
              >
                <RefreshCw size={13} className="mr-1.5" />
                重试
              </Button>
            </div>
          </Alert>
        )}

        {/* 主内容区 */}
        {loading ? (
          <div className="py-2">
            <ListSkeleton rows={6} />
          </div>
        ) : filteredAssets.length === 0 ? (
          <div
            data-testid="library-empty-state"
            className="flex flex-1 flex-col items-center justify-center rounded-2xl border border-dashed border-border-strong/60 bg-surface/60 px-6 py-16 text-center"
          >
            <div className="relative mb-4 flex size-14 items-center justify-center rounded-2xl border border-border bg-surface shadow-soft">
              <FolderOpen size={24} strokeWidth={1.6} className="text-muted" />
              <span className="absolute -right-1.5 -top-1.5 flex size-6 items-center justify-center rounded-full bg-primary text-primary-fg shadow-soft">
                <Sparkles size={12} />
              </span>
            </div>
            <h2 className="text-title font-semibold text-fg">
              {hasActiveFilter ? "没有匹配的文件" : "资料库还是空的"}
            </h2>
            <p className="mt-1.5 max-w-md text-body text-muted">
              {hasActiveFilter
                ? "尝试更换搜索关键词，或切换来源与文件分类筛选条件。"
                : "点击「上传文件」添加参考资料，或在会话中让助手生成报告、图表、网页与代码，所有文件都会自动沉淀到这里。"}
            </p>
            <div className="mt-5 flex flex-wrap items-center justify-center gap-2.5">
              {hasActiveFilter ? (
                <Button variant="secondary" size="sm" onClick={clearAllFilters}>
                  清除筛选
                </Button>
              ) : (
                <>
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={uploading}
                    onClick={() => uploadInputRef.current?.click()}
                    className="focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
                  >
                    <Upload size={14} className="mr-1.5" />
                    上传文件
                  </Button>
                  {(onStartChatWithPrompt || onBackToChat) && (
                    <Button
                      variant="primary"
                      size="sm"
                      onClick={() => {
                        if (onStartChatWithPrompt) {
                          onStartChatWithPrompt(
                            "请帮我整理一份结构化调研报告，并导出为可下载的文档文件。",
                          );
                        } else {
                          onBackToChat?.();
                        }
                      }}
                      className="focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
                    >
                      <Sparkles size={14} className="mr-1.5" />
                      新建会话
                    </Button>
                  )}
                </>
              )}
            </div>
          </div>
        ) : viewMode === "list" ? (
          <div className="flex flex-col gap-6" data-testid="library-list-view">
            {dateGroups.map((group) => (
              <section key={group.key} aria-label={`${group.label} (${group.items.length})`}>
                <div className="mb-1.5 flex items-center gap-1.5 px-0.5 text-meta font-medium text-muted">
                  <span>{group.label}</span>
                  <span className="text-caption tabular-nums text-faint">
                    ({group.items.length})
                  </span>
                </div>
                <ul className="divide-y divide-border/50 border-t border-border/60 sm:divide-y-0">
                  {group.items.map((asset) => (
                    <LibraryListRow
                      key={asset.id}
                      asset={asset}
                      category={classifyAssetCategory(asset)}
                      sessionTitle={asset.sessionId ? sessionTitleMap.get(asset.sessionId) : undefined}
                      pinning={pinningIds.has(asset.id)}
                      mutating={mutatingIds.has(asset.id)}
                      onPreview={(a, u) => setPreviewTarget({ asset: a, url: u ?? null })}
                      onCopyPath={(a) => void handleCopyPath(a)}
                      onQuoteInChat={onStartChatWithPrompt ? handleQuoteInChat : undefined}
                      onOpenSession={onOpenSession}
                      onTogglePin={(a) => void handleTogglePin(a)}
                      onRename={(a) => void handleRename(a)}
                      onDelete={(a) => void handleDelete(a)}
                    />
                  ))}
                </ul>
              </section>
            ))}
          </div>
        ) : (
          <div
            data-testid="library-grid-view"
            className="grid grid-cols-1 gap-3.5 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4"
          >
            {filteredAssets.map((asset) => (
              <LibraryGridCard
                key={asset.id}
                asset={asset}
                category={classifyAssetCategory(asset)}
                sessionTitle={asset.sessionId ? sessionTitleMap.get(asset.sessionId) : undefined}
                pinning={pinningIds.has(asset.id)}
                mutating={mutatingIds.has(asset.id)}
                onPreview={(a, u) => setPreviewTarget({ asset: a, url: u ?? null })}
                onCopyPath={(a) => void handleCopyPath(a)}
                onQuoteInChat={onStartChatWithPrompt ? handleQuoteInChat : undefined}
                onOpenSession={onOpenSession}
                onTogglePin={(a) => void handleTogglePin(a)}
                onRename={(a) => void handleRename(a)}
                onDelete={(a) => void handleDelete(a)}
              />
            ))}
          </div>
        )}
      </div>

      <AssetPreviewModal
        asset={previewTarget?.asset ?? null}
        initialUrl={previewTarget?.url ?? null}
        mutating={previewTarget ? mutatingIds.has(previewTarget.asset.id) : false}
        onClose={() => setPreviewTarget(null)}
        onQuoteInChat={onStartChatWithPrompt ? handleQuoteInChat : undefined}
        onCopyPath={(a) => void handleCopyPath(a)}
        onRename={(a) => void handleRename(a)}
        onDelete={(a) => void handleDelete(a)}
      />
      {promptEl}
      {confirmEl}
    </div>
  );
}

export default LibraryWorkspaceView;
