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
  Pin,
  RefreshCw,
  Search,
  Sparkles,
  Star,
  X,
} from "lucide-react";
import { type ReactElement, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, apiErrorMessage } from "../../lib/api";
import { formatBytes, openInNewTab } from "../../lib/chat/download";
import type { AuthSession, ProjectAsset, Session } from "../../lib/types";
import { cn } from "../../lib/utils";
import { useFreshSignedUrl, useSignedDownload, useSignedSrc } from "../chat/media";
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
  Spinner,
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

function extractExtension(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? name;
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return "";
  return base.slice(dot + 1).toLowerCase();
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
        <div className="mt-2 grid grid-cols-3 gap-1 rounded-md border border-border/70 bg-surface p-2">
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
        <div className="mt-2 space-y-1.5 rounded-md border border-border/70 bg-code px-2.5 py-2 font-mono">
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
        <div className="mt-2 flex items-center gap-2 rounded-md border border-border/70 bg-surface px-2.5 py-2">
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
        <div className="mt-2 space-y-1.5 rounded-md border border-border/70 bg-surface px-2.5 py-2">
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
  onPreview: (asset: ProjectAsset, resolvedUrl?: string | null) => void;
  onCopyPath: (asset: ProjectAsset) => void;
  onQuoteInChat?: (asset: ProjectAsset) => void;
  onOpenSession?: (sessionId: string) => void;
  onTogglePin: (asset: ProjectAsset) => void;
}

function LibraryListRow({
  asset,
  category,
  sessionTitle,
  pinning,
  onPreview,
  onCopyPath,
  onQuoteInChat,
  onOpenSession,
  onTogglePin,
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
  onPreview,
  onCopyPath,
  onQuoteInChat,
  onOpenSession,
  onTogglePin,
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
      className="oc-surface-card oc-surface-card-hover group flex flex-col overflow-hidden rounded-lg"
    >
      <LibraryCardPreview asset={asset} category={category} onPreview={onPreview} />

      <div className="flex flex-1 flex-col justify-between gap-2 p-3">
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
          </div>
        </div>
      </div>
    </article>
  );
}

function AssetPreviewModal({
  asset,
  initialUrl,
  onClose,
  onQuoteInChat,
  onCopyPath,
}: {
  asset: ProjectAsset | null;
  initialUrl: string | null;
  onClose: () => void;
  onQuoteInChat?: (asset: ProjectAsset) => void;
  onCopyPath: (asset: ProjectAsset) => void;
}) {
  const src = asset ? resolveAssetSrc(asset) : null;
  const { url: signedUrl } = useSignedSrc(src);
  const { get } = useFreshSignedUrl(src);
  const { state, start } = useSignedDownload(src, asset?.name ?? "file");
  const displayUrl = initialUrl || signedUrl;
  const category = asset ? classifyAssetCategory(asset) : "other";

  const handleOpenNewTab = async () => {
    const resolved = (await get()) || displayUrl;
    if (resolved) openInNewTab(resolved);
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
              {asset.containerPath && (
                <p className="break-all rounded-md bg-surface px-3 py-2 font-mono text-caption text-muted">
                  {asset.containerPath}
                </p>
              )}
              {asset.excerpt && (
                <p className="whitespace-pre-wrap text-body text-fg/90">{asset.excerpt}</p>
              )}
            </div>
          )}

          <div className="flex flex-wrap items-center justify-end gap-2">
            {(asset.containerPath || asset.url) && (
              <Button variant="ghost" size="sm" onClick={() => onCopyPath(asset)}>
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
              >
                <MessageSquareQuote size={14} className="mr-1.5" />
                在对话中引用
              </Button>
            )}
            {src && (
              <Button variant="secondary" size="sm" onClick={() => void handleOpenNewTab()}>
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
  const [query, setQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [sourceFilter, setSourceFilter] = useState<LibrarySourceFilter>("all");
  const [categoryFilter, setCategoryFilter] = useState<LibraryCategory>("all");
  const [viewMode, setViewMode] = useState<ViewMode>("list");
  const [pinningIds, setPinningIds] = useState<Set<string>>(() => new Set());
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
        {/* 顶栏：左标题 + 计数徽标；右 240×32 搜索框 + 来源过滤 + 列表/网格切换 */}
        <header className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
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
            <h1 className="text-xl font-semibold tracking-tight text-fg">资料库</h1>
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

          <div className="flex flex-wrap items-center gap-2">
            {/* 240×32px 圆角搜索框 */}
            <label className="relative w-full sm:w-[240px]">
              <Search
                size={14}
                className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-faint"
                aria-hidden="true"
              />
              <input
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="搜索文件"
                aria-label="搜索文件"
                className="h-8 w-full rounded-md border border-border-strong/75 bg-surface pl-8 pr-7 text-base text-fg placeholder:text-faint outline-none transition-colors focus:border-accent focus:ring-2 focus:ring-ring/25 md:text-sm"
              />
              {query && (
                <button
                  type="button"
                  aria-label="清空搜索"
                  onClick={() => {
                    setQuery("");
                    setDebouncedQuery("");
                  }}
                  className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-faint hover:text-fg"
                >
                  <X size={13} />
                </button>
              )}
            </label>

            {/* 来源过滤 */}
            <div
              role="group"
              aria-label="文件来源筛选"
              className="inline-flex h-8 items-center rounded-md border border-border bg-surface p-0.5"
            >
              {SOURCE_OPTIONS.map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  aria-pressed={sourceFilter === opt.id}
                  onClick={() => setSourceFilter(opt.id)}
                  className={cn(
                    "h-full rounded-sm px-2.5 text-meta transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    sourceFilter === opt.id
                      ? "bg-active/90 font-medium text-fg"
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
              className="inline-flex h-8 items-center rounded-md border border-border bg-surface p-0.5"
            >
              <button
                type="button"
                aria-label="网格视图"
                aria-pressed={viewMode === "grid"}
                onClick={() => setViewMode("grid")}
                className={cn(
                  "inline-flex h-full items-center justify-center rounded-sm px-2 transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  viewMode === "grid"
                    ? "bg-active/90 text-fg"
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
                  "inline-flex h-full items-center justify-center rounded-sm px-2 transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  viewMode === "list"
                    ? "bg-active/90 text-fg"
                    : "text-muted hover:text-fg",
                )}
              >
                <List size={14} />
              </button>
            </div>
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
                  "inline-flex shrink-0 items-center gap-1.5 rounded-md px-3 py-1.5 text-meta transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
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
                : "在对话中拖拽上传参考资料，或让助手生成报告、图表、网页与代码后，所有文件都会自动沉淀到这里。"}
            </p>
            <div className="mt-5 flex flex-wrap items-center justify-center gap-2.5">
              {hasActiveFilter ? (
                <Button variant="secondary" size="sm" onClick={clearAllFilters}>
                  清除筛选
                </Button>
              ) : (
                (onStartChatWithPrompt || onBackToChat) && (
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
                  >
                    <Sparkles size={14} className="mr-1.5" />
                    新建任务
                  </Button>
                )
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
                      onPreview={(a, u) => setPreviewTarget({ asset: a, url: u ?? null })}
                      onCopyPath={(a) => void handleCopyPath(a)}
                      onQuoteInChat={onStartChatWithPrompt ? handleQuoteInChat : undefined}
                      onOpenSession={onOpenSession}
                      onTogglePin={(a) => void handleTogglePin(a)}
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
                onPreview={(a, u) => setPreviewTarget({ asset: a, url: u ?? null })}
                onCopyPath={(a) => void handleCopyPath(a)}
                onQuoteInChat={onStartChatWithPrompt ? handleQuoteInChat : undefined}
                onOpenSession={onOpenSession}
                onTogglePin={(a) => void handleTogglePin(a)}
              />
            ))}
          </div>
        )}
      </div>

      <AssetPreviewModal
        asset={previewTarget?.asset ?? null}
        initialUrl={previewTarget?.url ?? null}
        onClose={() => setPreviewTarget(null)}
        onQuoteInChat={onStartChatWithPrompt ? handleQuoteInChat : undefined}
        onCopyPath={(a) => void handleCopyPath(a)}
      />
    </div>
  );
}

export default LibraryWorkspaceView;
