import {
  ArrowLeft,
  Check,
  Copy,
  Download,
  ExternalLink,
  FolderOpen,
  Info,
  LayoutGrid,
  List,
  MessageSquareQuote,
  MoreHorizontal,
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
import { PROJECT_COLORS } from "../../lib/projectColors";
import { DEFAULT_TEXT_PREVIEW_MAX_BYTES, TextPreviewHttpError } from "../../lib/projectAssetsTextPreview";
import type { AuthSession, ProjectAsset, Session } from "../../lib/types";
import { cn } from "../../lib/utils";
import { useFreshSignedUrl, useSignedDownload } from "../chat/media";
import { Markdown } from "../Markdown";
import {
  Alert,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  EmptyState,
  IconButton,
  ListSkeleton,
  Modal,
  Select,
  type SelectOption,
  Skeleton,
  Spinner,
  type TabItem,
  Tabs,
  WorkspacePageShell,
  useConfirm,
  usePrompt,
  useToast,
} from "../ui";
import {
  extractAssetExtension,
  formatFileKindLabel,
  isAudioAsset,
  isPdfAsset,
  isVideoAsset,
  LibraryFileGlyph,
  LibraryFileTile,
  resolveAssetSources,
  useAssetThumbnailUrl,
} from "./LibraryFileVisual";
import { usePreviewSignedUrl } from "./usePreviewSignedUrl";

export interface LibraryProjectOption {
  id: string;
  name: string;
  color?: string | null;
}

/** 结构化资料库文件引用（与 ComposerLibraryFileRef 同构，供输入框直接挂载文件 Chip）。 */
export interface LibraryChatFileRef {
  id: string;
  name: string;
  url?: string;
  containerPath?: string;
  mime?: string;
  source?: "upload" | "output";
  sizeBytes?: number;
}

export interface LibraryAttachToChatOptions {
  /** "current"（默认）附加到当前活跃会话保留上下文；"new" 新建会话并附加。 */
  target?: "current" | "new";
}

export interface LibraryWorkspaceViewProps {
  auth: AuthSession;
  sessions?: Pick<Session, "id" | "title">[];
  /** 可选项目列表（用于项目筛选与归属标签）；未传时组件自动调用 listChatProjects 拉取。 */
  projects?: ReadonlyArray<LibraryProjectOption>;
  onOpenSession?: (sessionId: string) => void;
  /** 将资料库文件以结构化文件 Chip 附加到对话输入框（默认附加到当前会话，不丢上下文）。 */
  onAttachAssetToChat?: (
    file: LibraryChatFileRef,
    options?: LibraryAttachToChatOptions,
  ) => void;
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
export type LibraryProjectFilter = "all" | "none" | (string & {});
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

const MAX_TEXT_PREVIEW_BYTES = DEFAULT_TEXT_PREVIEW_MAX_BYTES;
const LIBRARY_LIST_LIMIT = 200;
const LIBRARY_SEARCH_LIMIT = 50;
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

const VIEW_MODE_STORAGE_KEY = "oc:library:view-mode";

function readStoredViewMode(): ViewMode {
  try {
    const raw = window.localStorage.getItem(VIEW_MODE_STORAGE_KEY);
    if (raw === "grid" || raw === "list") return raw;
  } catch {
    // ignore storage access errors
  }
  return "list";
}

function writeStoredViewMode(mode: ViewMode): void {
  try {
    window.localStorage.setItem(VIEW_MODE_STORAGE_KEY, mode);
  } catch {
    // ignore storage access errors
  }
}

function isMarkdownAsset(asset: Pick<ProjectAsset, "mime" | "name">): boolean {
  const mime = (asset.mime ?? "").toLowerCase().trim();
  const ext = extractAssetExtension(asset.name);
  return mime === "text/markdown" || ext === "md" || ext === "markdown" || ext === "mdx";
}

function isTextPreviewableAsset(asset: Pick<ProjectAsset, "mime" | "name">): boolean {
  const mime = (asset.mime ?? "").toLowerCase().trim();
  const ext = extractAssetExtension(asset.name);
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
  const ext = extractAssetExtension(asset.name);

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
  return resolveAssetSources(asset).primary;
}

export function toLibraryChatFileRef(asset: ProjectAsset): LibraryChatFileRef {
  return {
    id: asset.id,
    name: asset.name,
    ...(asset.url ? { url: asset.url } : {}),
    ...(asset.containerPath ? { containerPath: asset.containerPath } : {}),
    ...(asset.mime ? { mime: asset.mime } : {}),
    source: asset.source,
    ...(asset.sizeBytes != null ? { sizeBytes: asset.sizeBytes } : {}),
  };
}

export function buildQuotePrompt(asset: ProjectAsset): string {
  const location = asset.containerPath ? `（路径：${asset.containerPath}）` : "";
  return `请参考资料库中的文件「${asset.name}」${location}，帮我继续分析并处理：`;
}

function projectColorDotClass(color?: string | null): string {
  return PROJECT_COLORS.find((c) => c.key === color)?.dotClass ?? "bg-accent/70";
}

function ProjectOwnershipBadge({
  project,
  showUnassigned = false,
}: {
  project?: LibraryProjectOption | null;
  showUnassigned?: boolean;
}) {
  if (project) {
    return (
      <span
        data-testid="library-asset-project-badge"
        data-project-id={project.id}
        title={`所属项目：${project.name}`}
        className="inline-flex max-w-[140px] shrink-0 items-center gap-1 rounded-full border border-border/75 bg-hover/65 px-2 py-0.5 text-micro font-medium text-muted"
      >
        <span
          aria-hidden="true"
          className={cn("size-1.5 shrink-0 rounded-full", projectColorDotClass(project.color))}
        />
        <span className="truncate">{project.name}</span>
      </span>
    );
  }
  if (!showUnassigned) return null;
  return (
    <span
      data-testid="library-asset-project-badge"
      data-project-id="none"
      className="inline-flex shrink-0 items-center rounded-full border border-border/55 bg-hover/35 px-1.5 py-0.5 text-micro text-faint"
    >
      未归属
    </span>
  );
}

function LibraryCardPreview({
  asset,
  category,
  galleryMode = false,
  onPreview,
}: {
  asset: ProjectAsset;
  category: Exclude<LibraryCategory, "all">;
  galleryMode?: boolean;
  onPreview: (asset: ProjectAsset) => void;
}) {
  const isImage = category === "image";
  const isVideo = isVideoAsset(asset);
  const { primary } = resolveAssetSources(asset);
  const { thumbUrl, failed, handleImgError } = useAssetThumbnailUrl(asset, isImage);
  const aspectClass = galleryMode ? "aspect-[4/3]" : "aspect-[16/11]";

  if (isImage) {
    return (
      <button
        type="button"
        onClick={() => onPreview(asset)}
        className={cn(
          "group/preview relative flex w-full items-center justify-center overflow-hidden bg-white outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring dark:bg-surface",
          aspectClass,
        )}
        aria-label={`预览图片 ${asset.name}`}
      >
        {thumbUrl && !failed ? (
          <img
            data-testid="library-grid-image-preview"
            src={thumbUrl}
            alt={asset.name}
            loading="lazy"
            decoding="async"
            onError={handleImgError}
            className="h-full w-full object-cover transition-transform duration-300 group-hover/preview:scale-[1.03]"
          />
        ) : primary && !failed ? (
          <div
            aria-hidden="true"
            className="h-full w-full animate-pulse bg-hover/65"
          />
        ) : (
          <div className="flex flex-col items-center gap-1.5 text-faint">
            <LibraryFileGlyph asset={asset} category={category} size={34} />
          </div>
        )}
      </button>
    );
  }

  if (isVideo) {
    const ext = (extractAssetExtension(asset.name) || "VIDEO").toUpperCase();
    return (
      <button
        type="button"
        onClick={() => onPreview(asset)}
        className={cn(
          "group/preview relative flex w-full items-center justify-center overflow-hidden bg-gradient-to-b from-[#1a2434] via-[#131b27] to-[#0d131d] outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          aspectClass,
        )}
        aria-label={`打开 ${asset.name}`}
      >
        <span
          aria-hidden="true"
          className="flex size-12 items-center justify-center rounded-full border-2 border-white/90 bg-black/25 text-white shadow-sm backdrop-blur-[2px] transition-transform duration-200 group-hover/preview:scale-105"
        >
          <svg viewBox="0 0 16 16" fill="currentColor" className="size-5 translate-x-[1.5px]">
            <path d="M4.5 3.1a.8.8 0 0 1 1.24-.67l7.3 4.9a.8.8 0 0 1 0 1.34l-7.3 4.9A.8.8 0 0 1 4.5 12.9V3.1Z" />
          </svg>
        </span>
        <span className="pointer-events-none absolute bottom-2 right-2 rounded-md bg-black/50 px-1.5 py-0.5 font-mono text-micro font-medium text-white/90 backdrop-blur-xs">
          {ext}
        </span>
      </button>
    );
  }

  const excerptText = asset.excerpt?.trim() || "";
  const showPageExcerpt =
    Boolean(excerptText) && (category === "document" || category === "code") && !isPdfAsset(asset);

  if (showPageExcerpt) {
    return (
      <button
        type="button"
        onClick={() => onPreview(asset)}
        className={cn(
          "group/preview relative flex w-full flex-col justify-start overflow-hidden bg-white px-3.5 py-3 text-left transition-colors hover:bg-neutral-50/70 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring dark:bg-surface dark:hover:bg-hover/35",
          aspectClass,
        )}
        aria-label={`打开 ${asset.name}`}
      >
        <p className="line-clamp-6 whitespace-pre-wrap break-words text-[11px] leading-[1.55] text-neutral-700 dark:text-neutral-300">
          {excerptText}
        </p>
        <span
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 bottom-0 h-6 bg-gradient-to-t from-white to-transparent dark:from-surface"
        />
      </button>
    );
  }

  return (
    <button
      type="button"
      onClick={() => onPreview(asset)}
      className={cn(
        "group/preview relative flex w-full items-center justify-center overflow-hidden bg-white transition-colors hover:bg-neutral-50/70 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring dark:bg-surface dark:hover:bg-hover/35",
        aspectClass,
      )}
      aria-label={`打开 ${asset.name}`}
    >
      <span className="transition-transform duration-200 group-hover/preview:scale-105">
        <LibraryFileGlyph asset={asset} category={category} size={36} />
      </span>
    </button>
  );
}

const MENU_ITEM_TOUCH_CLASS = "[@media(hover:none)]:min-h-11";

function useDownloadErrorToast(phase: "idle" | "downloading" | "error") {
  const toast = useToast();
  const prevPhaseRef = useRef(phase);

  useEffect(() => {
    if (phase === "error" && prevPhaseRef.current !== "error") {
      toast("下载失败，请稍后重试", "error");
    }
    prevPhaseRef.current = phase;
  }, [phase, toast]);
}

function LibraryAssetMenuItems({
  asset,
  src,
  pathValue,
  pinning,
  mutating,
  onPreview,
  onDownload,
  onCopyPath,
  onQuoteInChat,
  onQuoteInNewChat,
  onOpenSession,
  onTogglePin,
  onRename,
  onDelete,
}: {
  asset: ProjectAsset;
  src: string | null;
  pathValue: string | null;
  pinning: boolean;
  mutating: boolean;
  onPreview: (asset: ProjectAsset) => void;
  onDownload: () => void;
  onCopyPath: (asset: ProjectAsset) => void;
  onQuoteInChat?: (asset: ProjectAsset) => void;
  onQuoteInNewChat?: (asset: ProjectAsset) => void;
  onOpenSession?: (sessionId: string) => void;
  onTogglePin: (asset: ProjectAsset) => void;
  onRename: (asset: ProjectAsset) => void;
  onDelete: (asset: ProjectAsset) => void;
}) {
  return (
    <>
      <DropdownMenuItem
        disabled={!src}
        onSelect={() => onPreview(asset)}
        className={MENU_ITEM_TOUCH_CLASS}
      >
        <ExternalLink size={14} className="mr-2 text-muted" />
        预览 / 打开
      </DropdownMenuItem>
      <DropdownMenuItem
        disabled={!src}
        onSelect={onDownload}
        className={MENU_ITEM_TOUCH_CLASS}
      >
        <Download size={14} className="mr-2 text-muted" />
        下载文件
      </DropdownMenuItem>
      <DropdownMenuItem
        disabled={!pathValue}
        onSelect={() => onCopyPath(asset)}
        className={MENU_ITEM_TOUCH_CLASS}
      >
        <Copy size={14} className="mr-2 text-muted" />
        复制路径
      </DropdownMenuItem>
      {onQuoteInChat && (
        <DropdownMenuItem
          onSelect={() => onQuoteInChat(asset)}
          className={MENU_ITEM_TOUCH_CLASS}
        >
          <MessageSquareQuote size={14} className="mr-2 text-muted" />
          在对话中引用
        </DropdownMenuItem>
      )}
      {onQuoteInNewChat && (
        <DropdownMenuItem
          onSelect={() => onQuoteInNewChat(asset)}
          className={MENU_ITEM_TOUCH_CLASS}
        >
          <Sparkles size={14} className="mr-2 text-muted" />
          新建会话并引用
        </DropdownMenuItem>
      )}
      {asset.sessionId && onOpenSession && (
        <DropdownMenuItem
          onSelect={() => onOpenSession(asset.sessionId!)}
          className={MENU_ITEM_TOUCH_CLASS}
        >
          <FolderOpen size={14} className="mr-2 text-muted" />
          定位原会话
        </DropdownMenuItem>
      )}
      <DropdownMenuSeparator />
      <DropdownMenuItem
        disabled={pinning}
        onSelect={() => onTogglePin(asset)}
        className={MENU_ITEM_TOUCH_CLASS}
      >
        <Pin size={14} className="mr-2 text-muted" />
        {asset.pinned ? "取消置顶常用" : "置顶常用"}
      </DropdownMenuItem>
      <DropdownMenuItem
        disabled={mutating}
        onSelect={() => onRename(asset)}
        className={MENU_ITEM_TOUCH_CLASS}
      >
        <Pencil size={14} className="mr-2 text-muted" />
        重命名
      </DropdownMenuItem>
      <DropdownMenuSeparator />
      <DropdownMenuItem
        destructive
        disabled={mutating}
        onSelect={() => onDelete(asset)}
        className={MENU_ITEM_TOUCH_CLASS}
      >
        <Trash2 size={14} className="mr-2" />
        删除文件
      </DropdownMenuItem>
    </>
  );
}

interface AssetActionProps {
  asset: ProjectAsset;
  category: Exclude<LibraryCategory, "all">;
  sessionTitle?: string;
  project?: LibraryProjectOption | null;
  showUnassignedProject?: boolean;
  pinning: boolean;
  mutating?: boolean;
  onPreview: (asset: ProjectAsset) => void;
  onCopyPath: (asset: ProjectAsset) => void;
  onQuoteInChat?: (asset: ProjectAsset) => void;
  onQuoteInNewChat?: (asset: ProjectAsset) => void;
  onOpenSession?: (sessionId: string) => void;
  onTogglePin: (asset: ProjectAsset) => void;
  onRename: (asset: ProjectAsset) => void;
  onDelete: (asset: ProjectAsset) => void;
}

function LibraryListRow({
  asset,
  category,
  sessionTitle,
  project,
  showUnassignedProject = false,
  pinning,
  mutating = false,
  onPreview,
  onCopyPath,
  onQuoteInChat,
  onQuoteInNewChat,
  onOpenSession,
  onTogglePin,
  onRename,
  onDelete,
}: AssetActionProps) {
  const src = resolveAssetSrc(asset);
  const { state, start, cancel } = useSignedDownload(src, asset.name);
  useDownloadErrorToast(state.phase);
  const timeLabel = formatTimeHm(asset.updatedAt || asset.createdAt);
  const sizeLabel = formatBytes(asset.sizeBytes);
  const kindLabel = formatFileKindLabel(asset, category);
  const sourceLabel = asset.source === "upload" ? "手动上传" : "会话产出";
  const pathValue = asset.containerPath || asset.url;

  return (
    <li
      data-testid="library-list-row"
      data-asset-id={asset.id}
      className="group flex items-center justify-between gap-3 border-b border-border/60 py-3 transition-colors last:border-b-0 hover:bg-hover/40 sm:rounded-xl sm:border-b-0 sm:px-2.5 sm:hover:bg-hover/55"
    >
      <div className="flex min-w-0 flex-1 items-center gap-3.5">
        <button
          type="button"
          onClick={() => onPreview(asset)}
          className="shrink-0 rounded-[11px] outline-none transition-transform duration-150 hover:scale-[1.03] focus-visible:ring-2 focus-visible:ring-ring"
          aria-label={`预览 ${asset.name}`}
        >
          <LibraryFileTile asset={asset} category={category} size="md" showImageThumb />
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
            <ProjectOwnershipBadge
              project={project}
              showUnassigned={showUnassignedProject && !asset.projectId}
            />
          </div>
          <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-caption text-faint">
            <span>{kindLabel}</span>
            <span aria-hidden="true">·</span>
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
              aria-label={
                state.phase === "downloading"
                  ? "取消下载"
                  : state.phase === "error"
                    ? `重试下载 ${asset.name}`
                    : `下载 ${asset.name}`
              }
              title={
                state.phase === "downloading"
                  ? "取消下载"
                  : state.phase === "error"
                    ? "下载失败，点击重试"
                    : "下载"
              }
              variant="ghost"
              size="sm"
              shape="square"
              onClick={() => (state.phase === "downloading" ? cancel() : void start())}
              className={state.phase === "error" ? "text-danger hover:text-danger" : undefined}
            >
              {state.phase === "downloading" ? (
                <Spinner size={13} />
              ) : state.phase === "error" ? (
                <RefreshCw size={14} />
              ) : (
                <Download size={14} />
              )}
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
            <LibraryAssetMenuItems
              asset={asset}
              src={src}
              pathValue={pathValue}
              pinning={pinning}
              mutating={mutating}
              onPreview={onPreview}
              onDownload={() => void start()}
              onCopyPath={onCopyPath}
              onQuoteInChat={onQuoteInChat}
              onQuoteInNewChat={onQuoteInNewChat}
              onOpenSession={onOpenSession}
              onTogglePin={onTogglePin}
              onRename={onRename}
              onDelete={onDelete}
            />
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </li>
  );
}

function LibraryGridCard({
  asset,
  category,
  galleryMode = false,
  sessionTitle,
  project,
  showUnassignedProject = false,
  pinning,
  mutating = false,
  onPreview,
  onCopyPath,
  onQuoteInChat,
  onQuoteInNewChat,
  onOpenSession,
  onTogglePin,
  onRename,
  onDelete,
}: AssetActionProps & { galleryMode?: boolean }) {
  const src = resolveAssetSrc(asset);
  const { state, start, cancel } = useSignedDownload(src, asset.name);
  useDownloadErrorToast(state.phase);
  const sizeLabel = formatBytes(asset.sizeBytes);
  const kindLabel = formatFileKindLabel(asset, category);
  const pathValue = asset.containerPath || asset.url;

  return (
    <article
      data-testid="library-grid-card"
      data-asset-id={asset.id}
      className="group flex flex-col overflow-hidden rounded-2xl border border-black/[0.07] bg-white shadow-[0_1px_3px_rgba(0,0,0,0.04)] transition-all duration-150 hover:border-black/[0.14] hover:shadow-[0_6px_20px_-6px_rgba(0,0,0,0.10)] dark:border-white/[0.09] dark:bg-surface dark:hover:border-white/[0.18]"
    >
      <LibraryCardPreview
        asset={asset}
        category={category}
        galleryMode={galleryMode}
        onPreview={onPreview}
      />

      <div className="flex flex-1 flex-col justify-between gap-2 border-t border-black/[0.06] bg-white px-3 py-2.5 dark:border-white/[0.08] dark:bg-surface sm:px-3.5 sm:py-3">
        <div className="min-w-0">
          <div className="flex items-start justify-between gap-1.5">
            <button
              type="button"
              onClick={() => onPreview(asset)}
              className="truncate rounded text-left text-[13px] font-medium text-fg hover:underline outline-none focus-visible:ring-2 focus-visible:ring-ring sm:text-body"
              title={asset.name}
            >
              {asset.name}
            </button>
            {asset.pinned && (
              <Star
                size={13}
                className="mt-0.5 shrink-0 fill-current text-warning"
                aria-label="常用文件"
              />
            )}
          </div>
          <p className="mt-0.5 truncate text-caption text-faint">
            {kindLabel}
            {sizeLabel ? ` · ${sizeLabel}` : ""}
            {sessionTitle ? ` · ${sessionTitle}` : ""}
          </p>
          {(project || (showUnassignedProject && !asset.projectId)) && (
            <div className="mt-1.5 flex items-center">
              <ProjectOwnershipBadge
                project={project}
                showUnassigned={showUnassignedProject && !asset.projectId}
              />
            </div>
          )}
        </div>

        <div className="flex items-center justify-between gap-0.5 pt-1 text-faint opacity-80 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100">
          <div className="flex min-w-0 items-center gap-0.5">
            {onQuoteInChat && (
              <IconButton
                aria-label={`在对话中引用 ${asset.name}`}
                title="在对话中引用"
                variant="ghost"
                size="sm"
                shape="square"
                onClick={() => onQuoteInChat(asset)}
                className={src ? "hidden sm:inline-flex" : undefined}
              >
                <MessageSquareQuote size={13} />
              </IconButton>
            )}
            {src && (
              <IconButton
                aria-label={
                  state.phase === "downloading"
                    ? "取消下载"
                    : state.phase === "error"
                      ? `重试下载 ${asset.name}`
                      : `下载 ${asset.name}`
                }
                title={
                  state.phase === "downloading"
                    ? "取消下载"
                    : state.phase === "error"
                      ? "下载失败，点击重试"
                      : "下载"
                }
                variant="ghost"
                size="sm"
                shape="square"
                onClick={() => (state.phase === "downloading" ? cancel() : void start())}
                className={state.phase === "error" ? "text-danger hover:text-danger" : undefined}
              >
                {state.phase === "downloading" ? (
                  <Spinner size={12} />
                ) : state.phase === "error" ? (
                  <RefreshCw size={13} />
                ) : (
                  <Download size={13} />
                )}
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
                className="hidden sm:inline-flex"
              >
                <Copy size={13} />
              </IconButton>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-0.5">
            {asset.sessionId && onOpenSession && (
              <IconButton
                aria-label={`定位原会话 ${asset.name}`}
                title="定位原会话"
                variant="ghost"
                size="sm"
                shape="square"
                onClick={() => onOpenSession(asset.sessionId!)}
                className="hidden sm:inline-flex"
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
              className={cn("hidden sm:inline-flex", asset.pinned && "text-warning")}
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
              <DropdownMenuContent align="end" className="w-48">
                <LibraryAssetMenuItems
                  asset={asset}
                  src={src}
                  pathValue={pathValue}
                  pinning={pinning}
                  mutating={mutating}
                  onPreview={onPreview}
                  onDownload={() => void start()}
                  onCopyPath={onCopyPath}
                  onQuoteInChat={onQuoteInChat}
                  onQuoteInNewChat={onQuoteInNewChat}
                  onOpenSession={onOpenSession}
                  onTogglePin={onTogglePin}
                  onRename={onRename}
                  onDelete={onDelete}
                />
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
  project,
  mutating = false,
  onClose,
  onQuoteInChat,
  onCopyPath,
  onRename,
  onDelete,
}: {
  asset: ProjectAsset | null;
  project?: LibraryProjectOption | null;
  mutating?: boolean;
  onClose: () => void;
  onQuoteInChat?: (asset: ProjectAsset) => void;
  onCopyPath: (asset: ProjectAsset) => void;
  onRename?: (asset: ProjectAsset) => void;
  onDelete?: (asset: ProjectAsset) => void;
}) {
  const toast = useToast();
  const src = asset ? resolveAssetSrc(asset) : null;
  const {
    url: displayUrl,
    loading: previewSigning,
    failed: previewMediaFailed,
    attemptKey,
    handleMediaError,
    retry: retryPreviewSign,
  } = usePreviewSignedUrl(asset);
  const { get } = useFreshSignedUrl(src);
  const { state, start } = useSignedDownload(src, asset?.name ?? "file");
  const [failedAssetId, setFailedAssetId] = useState<string | null>(null);
  const prevDownloadPhaseRef = useRef(state.phase);
  useEffect(() => {
    if (state.phase === "error" && prevDownloadPhaseRef.current !== "error") {
      setFailedAssetId(asset?.id ?? null);
      toast("下载失败，请稍后重试", "error");
    } else if (state.phase !== "error") {
      setFailedAssetId(null);
    }
    prevDownloadPhaseRef.current = state.phase;
  }, [state.phase, asset?.id, toast]);
  const isDownloadError = Boolean(asset) && state.phase === "error" && failedAssetId === asset?.id;
  const category = asset ? classifyAssetCategory(asset) : "other";
  const isPdf = asset ? isPdfAsset(asset) : false;
  const isVideo = asset ? isVideoAsset(asset) : false;
  const isAudio = asset ? isAudioAsset(asset) : false;
  const isMd = asset ? isMarkdownAsset(asset) : false;
  const isRichMedia = category === "image" || isVideo || isAudio || isPdf;
  const canPreviewText = Boolean(
    asset && !isRichMedia && isTextPreviewableAsset(asset),
  );
  const extLabel = asset ? (extractAssetExtension(asset.name) || category).toUpperCase() : "FILE";

  const [textLoading, setTextLoading] = useState(false);
  const [textContent, setTextContent] = useState<string | null>(null);
  const [textTruncated, setTextTruncated] = useState(false);
  const [textTotalBytes, setTextTotalBytes] = useState<number | null>(null);
  const [textError, setTextError] = useState<string | null>(null);
  const [copiedContent, setCopiedContent] = useState(false);

  useEffect(() => {
    setTextContent(null);
    setTextTruncated(false);
    setTextTotalBytes(null);
    setTextError(null);
    setCopiedContent(false);

    if (attemptKey < 0 || !asset || !canPreviewText || !displayUrl) {
      setTextLoading(false);
      return;
    }

    const ac = new AbortController();
    setTextLoading(true);

    void fetchTextPreview(displayUrl, {
      signal: ac.signal,
      maxBytes: MAX_TEXT_PREVIEW_BYTES,
    })
      .then((result) => {
        if (ac.signal.aborted) return;
        setTextContent(result.text);
        setTextTruncated(result.truncated);
        setTextTotalBytes(result.totalBytes ?? asset.sizeBytes ?? null);
      })
      .catch((err) => {
        if (ac.signal.aborted) return;
        if (
          err instanceof TextPreviewHttpError &&
          (err.status === 403 || err.status === 410) &&
          !previewMediaFailed
        ) {
          handleMediaError();
          return;
        }
        setTextError(apiErrorMessage(err, "加载文本预览失败"));
      })
      .finally(() => {
        if (!ac.signal.aborted) setTextLoading(false);
      });

    return () => ac.abort();
  }, [asset, canPreviewText, displayUrl, attemptKey, previewMediaFailed, handleMediaError]);

  const handleOpenNewTab = async () => {
    const resolved = (await get({ forceResign: true })) || displayUrl;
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
          {project && (
            <div className="flex items-center gap-2 text-caption text-muted">
              <span>所属项目</span>
              <ProjectOwnershipBadge project={project} />
            </div>
          )}

          {previewSigning && (isRichMedia || canPreviewText) ? (
            <div
              data-testid="asset-preview-loading"
              className="space-y-2 rounded-xl border border-border bg-surface p-4"
            >
              <Skeleton className="h-4 w-2/3 rounded-md" />
              <Skeleton className="h-4 w-full rounded-md" />
              <Skeleton className="h-40 w-full rounded-xl" />
            </div>
          ) : previewMediaFailed && isRichMedia ? (
            <div
              data-testid="asset-preview-media-error"
              className="oc-surface-recessed flex flex-col items-center justify-center gap-3 rounded-xl px-4 py-8 text-center"
            >
              <LibraryFileTile asset={asset} category={category} size="lg" showImageThumb={false} />
              <div className="space-y-1">
                <p className="text-body font-medium text-fg">预览加载失败</p>
                <p className="text-caption text-muted">
                  媒体签名可能已过期或网络波动，可尝试重新加载或下载查看。
                </p>
              </div>
              <Button
                variant="secondary"
                size="sm"
                onClick={retryPreviewSign}
                className="[@media(hover:none)]:min-h-11"
              >
                <RefreshCw size={13} className="mr-1.5" />
                重新加载
              </Button>
            </div>
          ) : category === "image" && displayUrl ? (
            <div className="flex max-h-[60vh] items-center justify-center overflow-hidden rounded-xl border border-border bg-bg p-2">
              <img
                key={`${asset.id}-img-${attemptKey}`}
                data-testid="asset-image-preview"
                src={displayUrl}
                alt={asset.name}
                onError={handleMediaError}
                className="max-h-[56vh] max-w-full rounded-md object-contain"
              />
            </div>
          ) : isVideo && displayUrl ? (
            <div className="overflow-hidden rounded-xl border border-border bg-black">
              <video
                key={`${asset.id}-video-${attemptKey}`}
                data-testid="asset-video-preview"
                src={displayUrl}
                controls
                playsInline
                onError={handleMediaError}
                className="max-h-[60vh] w-full"
              />
            </div>
          ) : isAudio && displayUrl ? (
            <div className="oc-surface-recessed space-y-3 rounded-xl p-4">
              <div className="flex items-center gap-3">
                <LibraryFileTile asset={asset} category={category} size="lg" showImageThumb={false} />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-section font-semibold text-fg">{asset.name}</p>
                  <p className="text-caption text-muted">
                    {formatFileKindLabel(asset, category)}
                    {asset.sizeBytes != null ? ` · ${formatBytes(asset.sizeBytes)}` : ""}
                  </p>
                </div>
              </div>
              <audio
                key={`${asset.id}-audio-${attemptKey}`}
                data-testid="asset-audio-preview"
                src={displayUrl}
                controls
                onError={handleMediaError}
                className="w-full"
              />
            </div>
          ) : isPdf && displayUrl ? (
            <div className="space-y-2">
              <iframe
                key={`${asset.id}-pdf-${attemptKey}`}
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
                  {textTotalBytes && textTotalBytes > MAX_TEXT_PREVIEW_BYTES
                    ? `文件较大（共 ${formatBytes(textTotalBytes)}），当前仅流式加载前 200 KB 内容；如需查看完整内容请下载文件。`
                    : "文件较大，当前仅在线展示前 200 KB 内容；如需查看完整内容请下载文件。"}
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
                <LibraryFileTile asset={asset} category={category} size="lg" showImageThumb={false} />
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

          {isDownloadError && (
            <Alert tone="danger">
              <div
                data-testid="asset-preview-download-error"
                className="flex flex-wrap items-center justify-between gap-2"
              >
                <span>下载失败，请检查网络或稍后重试。</span>
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => void start()}
                  className="[@media(hover:none)]:min-h-11"
                >
                  <RefreshCw size={13} className="mr-1.5" />
                  重试下载
                </Button>
              </div>
            </Alert>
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
                  ) : isDownloadError ? (
                    <RefreshCw size={14} className="mr-1.5" />
                  ) : (
                    <Download size={14} className="mr-1.5" />
                  )}
                  {isDownloadError ? "重试下载" : "下载"}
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
  projects,
  onOpenSession,
  onAttachAssetToChat,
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

  const [fetchedProjects, setFetchedProjects] = useState<LibraryProjectOption[]>([]);
  useEffect(() => {
    if (projects !== undefined) return;
    const reqIdentity = authIdentityKey;
    let cancelled = false;
    void api
      .listChatProjects(auth)
      .then((list) => {
        if (cancelled || authIdentityRef.current !== reqIdentity) return;
        setFetchedProjects(
          list
            .filter((p) => !p.archivedAt)
            .map((p) => ({ id: p.id, name: p.name, color: p.color ?? null })),
        );
      })
      .catch(() => {
        // 项目列表接口不可用或离线时静默降级，不影响资料库主流程
      });
    return () => {
      cancelled = true;
    };
  }, [auth, authIdentityKey, projects]);

  const effectiveProjects = projects ?? fetchedProjects;
  const projectMap = useMemo(
    () => new Map(effectiveProjects.map((p) => [p.id, p])),
    [effectiveProjects],
  );

  const [assets, setAssets] = useState<ProjectAsset[]>([]);
  const [fetchedLimit, setFetchedLimit] = useState<number>(LIBRARY_LIST_LIMIT);
  const [fetchedIsSearch, setFetchedIsSearch] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [query, setQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [sourceFilter, setSourceFilter] = useState<LibrarySourceFilter>("all");
  const [projectFilter, setProjectFilter] = useState<LibraryProjectFilter>("all");
  const [categoryFilter, setCategoryFilter] = useState<LibraryCategory>("all");
  const [viewMode, setViewModeState] = useState<ViewMode>(readStoredViewMode);
  const [forceListInImageTab, setForceListInImageTab] = useState(false);

  const setViewMode = useCallback(
    (next: ViewMode) => {
      setViewModeState(next);
      writeStoredViewMode(next);
      if (categoryFilter === "image") {
        setForceListInImageTab(next === "list");
      }
    },
    [categoryFilter],
  );

  const effectiveViewMode: ViewMode =
    categoryFilter === "image" && !forceListInImageTab ? "grid" : viewMode;
  const [pinningIds, setPinningIds] = useState<Set<string>>(() => new Set());
  const [mutatingIds, setMutatingIds] = useState<Set<string>>(() => new Set());
  const [previewAsset, setPreviewAsset] = useState<ProjectAsset | null>(null);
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

  // 拉取资料库（支持按 projectId / projectId=none 服务端筛选）
  useEffect(() => {
    if (reloadNonce < 0) return;
    const reqIdentity = authIdentityKey;
    const ac = new AbortController();
    const isSearch = debouncedQuery.length > 0;
    const requestLimit = isSearch ? LIBRARY_SEARCH_LIMIT : LIBRARY_LIST_LIMIT;
    const apiProjectId =
      projectFilter === "all" ? undefined : projectFilter === "none" ? null : projectFilter;
    setLoading(true);
    setError(null);

    void api
      .searchProjectAssets(auth, debouncedQuery, {
        source: sourceFilter === "all" ? undefined : sourceFilter,
        projectId: apiProjectId,
        limit: requestLimit,
        signal: ac.signal,
      })
      .then((list) => {
        if (ac.signal.aborted || authIdentityRef.current !== reqIdentity) return;
        setAssets(list);
        setFetchedLimit(requestLimit);
        setFetchedIsSearch(isSearch);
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
  }, [auth, authIdentityKey, debouncedQuery, sourceFilter, projectFilter, reloadNonce]);

  const sessionTitleMap = useMemo(
    () => new Map((sessions ?? []).map((s) => [s.id, s.title])),
    [sessions],
  );

  // 服务端全文搜索（q 非空）跨项目检索，前端同步按 projectFilter 兜底收窄，保证列表与分类计数严格一致
  const projectScopedAssets = useMemo(() => {
    if (projectFilter === "all") return assets;
    if (projectFilter === "none") return assets.filter((asset) => !asset.projectId);
    return assets.filter((asset) => asset.projectId === projectFilter);
  }, [assets, projectFilter]);

  const categoryCounts = useMemo(() => {
    const counts: Record<LibraryCategory, number> = {
      all: projectScopedAssets.length,
      document: 0,
      image: 0,
      code: 0,
      spreadsheet: 0,
      media: 0,
      other: 0,
    };
    for (const asset of projectScopedAssets) {
      counts[classifyAssetCategory(asset)] += 1;
    }
    return counts;
  }, [projectScopedAssets]);

  const filteredAssets = useMemo(() => {
    if (categoryFilter === "all") return projectScopedAssets;
    return projectScopedAssets.filter((asset) => classifyAssetCategory(asset) === categoryFilter);
  }, [projectScopedAssets, categoryFilter]);

  const dateGroups = useMemo(() => groupAssetsByDate(filteredAssets), [filteredAssets]);

  const projectFilterOptions = useMemo<SelectOption[]>(
    () => [
      { value: "all", label: "全部项目" },
      ...effectiveProjects.map((p) => ({ value: p.id, label: p.name })),
      { value: "none", label: "未归属" },
    ],
    [effectiveProjects],
  );

  const showUnassignedProjectBadge = effectiveProjects.length > 0 || projectFilter === "none";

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

  const canQuoteInChat = Boolean(onAttachAssetToChat || onStartChatWithPrompt);

  const handleQuoteInChat = useCallback(
    (asset: ProjectAsset) => {
      if (onAttachAssetToChat) {
        onAttachAssetToChat(toLibraryChatFileRef(asset), { target: "current" });
        return;
      }
      onStartChatWithPrompt?.(buildQuotePrompt(asset));
    },
    [onAttachAssetToChat, onStartChatWithPrompt],
  );

  const handleQuoteInNewChat = useCallback(
    (asset: ProjectAsset) => {
      onAttachAssetToChat?.(toLibraryChatFileRef(asset), { target: "new" });
    },
    [onAttachAssetToChat],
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
      const uploadProjectId =
        projectFilter !== "all" && projectFilter !== "none" ? projectFilter : null;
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
              projectId: uploadProjectId,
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
    [auth, projectFilter, toast, uploading],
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
      const trimmed = nextName?.trim();
      if (!trimmed || trimmed === asset.name) return;

      setMutatingIds((prev) => new Set(prev).add(asset.id));
      try {
        const updated = await api.patchProjectAsset(auth, asset.id, { name: trimmed });
        setAssets((cur) => cur.map((item) => (item.id === asset.id ? updated : item)));
        setPreviewAsset((cur) => (cur && cur.id === asset.id ? updated : cur));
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
        setPreviewAsset((cur) => (cur && cur.id === asset.id ? null : cur));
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

  const hasActiveFilter =
    Boolean(query.trim()) ||
    sourceFilter !== "all" ||
    projectFilter !== "all" ||
    categoryFilter !== "all";
  const clearAllFilters = () => {
    setQuery("");
    setDebouncedQuery("");
    setSourceFilter("all");
    setProjectFilter("all");
    setCategoryFilter("all");
  };

  const categoryTabItems = useMemo<TabItem[]>(
    () =>
      CATEGORY_TABS.map((tab) => {
        const count = categoryCounts[tab.id];
        return {
          value: tab.id,
          label: (
            <>
              <span>{tab.label}</span>
              {tab.id !== "all" && count > 0 && (
                <span className="text-caption tabular-nums text-faint">{count}</span>
              )}
            </>
          ),
        };
      }),
    [categoryCounts],
  );

  return (
    <WorkspacePageShell
      data-testid="library-workspace"
      maxWidth="wide"
      onOpenMobileNav={onOpenMobileNav}
      sidebarCollapsed={sidebarCollapsed}
      onExpandSidebar={onExpandSidebar}
      sessionUnreadCount={sessionUnreadCount}
      title={
        <>
          {onBackToChat && (
            <IconButton
              aria-label="返回对话"
              title="返回对话"
              variant="ghost"
              size="sm"
              shape="square"
              onClick={onBackToChat}
              className="size-8 shrink-0 rounded-lg text-muted hover:bg-hover hover:text-fg"
            >
              <ArrowLeft size={16} />
            </IconButton>
          )}
          <h1 className="truncate text-title font-semibold tracking-tight text-fg">资料库</h1>
        </>
      }
      count={
        <>
          <span
            data-testid="library-total-badge"
            className="inline-flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full bg-hover px-2 text-caption font-medium tabular-nums text-muted"
          >
            {filteredAssets.length}
          </span>
          {copiedId && (
            <span className="hidden items-center gap-1 text-caption text-success sm:inline-flex">
              <Check size={12} aria-hidden="true" />
              已复制
            </span>
          )}
        </>
      }
      headerRight={
        <>
          <input
            ref={uploadInputRef}
            type="file"
            multiple
            data-testid="library-upload-input"
            aria-label="选择上传文件"
            className="hidden"
            onChange={(e) => void handleUploadInputChange(e)}
          />

          {/* 桌面搜索框（移动端下沉至内容区首行） */}
          <div className="relative hidden w-48 sm:block md:w-60">
            <Search
              size={14}
              strokeWidth={1.75}
              aria-hidden="true"
              className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-faint"
            />
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索文件…"
              aria-label="搜索文件"
              className="h-8 w-full rounded-lg border border-border bg-surface pl-8 pr-7 text-body text-fg outline-none transition-colors placeholder:text-faint hover:border-border-strong focus:border-border-strong focus-visible:ring-2 focus-visible:ring-ring"
            />
            {query && (
              <button
                type="button"
                aria-label="清空搜索"
                onClick={() => {
                  setQuery("");
                  setDebouncedQuery("");
                }}
                className="absolute right-1.5 top-1/2 flex size-5 -translate-y-1/2 items-center justify-center rounded text-faint hover:bg-hover hover:text-fg"
              >
                <X size={12} aria-hidden="true" />
              </button>
            )}
          </div>

          {/* 上传参考资料主入口 */}
          <Button
            variant="primary"
            size="sm"
            loading={uploading}
            onClick={() => uploadInputRef.current?.click()}
            className="shrink-0 gap-1.5"
          >
            {!uploading && <Upload size={14} aria-hidden="true" />}
            <span>{uploading ? "上传中…" : "上传文件"}</span>
          </Button>
        </>
      }
    >
      {/* 移动端 <640px 独立全宽搜索框 */}
      <div className="relative sm:hidden">
        <Search
          size={15}
          strokeWidth={1.75}
          aria-hidden="true"
          className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-faint"
        />
        <input
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="搜索文件名…"
          aria-label="移动端搜索文件"
          className="h-11 w-full rounded-xl border border-border bg-surface pl-9 pr-9 text-base text-fg outline-none transition-colors placeholder:text-faint focus:border-border-strong focus-visible:ring-2 focus-visible:ring-ring"
        />
        {query && (
          <button
            type="button"
            aria-label="清空移动端搜索"
            onClick={() => {
              setQuery("");
              setDebouncedQuery("");
            }}
            className="absolute right-2 top-1/2 flex size-8 -translate-y-1/2 items-center justify-center rounded-lg text-faint hover:bg-hover hover:text-fg"
          >
            <X size={14} aria-hidden="true" />
          </button>
        )}
      </div>

      {/* 分类底线页签 + 来源筛选与视图切换工具条 */}
      <div className="flex flex-wrap items-end justify-between gap-3 border-b border-border/75">
        <Tabs
          variant="underline"
          size="md"
          bordered={false}
          aria-label="文件分类筛选"
          value={categoryFilter}
          onValueChange={(next) => {
            const nextCat = next as LibraryCategory;
            setCategoryFilter(nextCat);
            if (nextCat === "image") setForceListInImageTab(false);
          }}
          items={categoryTabItems}
          className="-mb-px"
        />

        <div className="mb-1.5 flex shrink-0 flex-wrap items-center gap-2">
          {/* 项目筛选（支持全部项目 / 具体项目 / 未归属） */}
          <Select
            aria-label="按项目筛选"
            data-testid="library-project-filter"
            value={projectFilter}
            onValueChange={(next) => setProjectFilter(next as LibraryProjectFilter)}
            options={projectFilterOptions}
            inputSize="sm"
            className="w-auto min-w-[116px] max-w-[180px]"
            selectClassName="h-8 rounded-lg pl-2.5 pr-8 text-caption [@media(hover:none)]:min-h-11"
          />

          {/* 来源过滤 */}
          <div
            role="group"
            aria-label="文件来源筛选"
            className="oc-surface-recessed inline-flex h-8 items-center rounded-lg p-0.5 [@media(hover:none)]:min-h-11"
          >
            {SOURCE_OPTIONS.map((opt) => (
              <button
                key={opt.id}
                type="button"
                aria-pressed={sourceFilter === opt.id}
                onClick={() => setSourceFilter(opt.id)}
                className={cn(
                  "h-full rounded-md px-2.5 text-caption transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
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
            className="oc-surface-recessed inline-flex h-8 items-center rounded-lg p-0.5 [@media(hover:none)]:min-h-11"
          >
            <button
              type="button"
              aria-label="网格视图"
              title="网格视图"
              aria-pressed={effectiveViewMode === "grid"}
              onClick={() => setViewMode("grid")}
              className={cn(
                "inline-flex h-full items-center justify-center gap-1 rounded-md px-2 text-caption transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                effectiveViewMode === "grid"
                  ? "oc-segmented-thumb font-medium text-fg"
                  : "text-muted hover:text-fg",
              )}
            >
              <LayoutGrid size={14} aria-hidden="true" />
              <span className="hidden sm:inline">网格</span>
            </button>
            <button
              type="button"
              aria-label="列表视图"
              title="列表视图"
              aria-pressed={effectiveViewMode === "list"}
              onClick={() => setViewMode("list")}
              className={cn(
                "inline-flex h-full items-center justify-center gap-1 rounded-md px-2 text-caption transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                effectiveViewMode === "list"
                  ? "oc-segmented-thumb font-medium text-fg"
                  : "text-muted hover:text-fg",
              )}
            >
              <List size={14} aria-hidden="true" />
              <span className="hidden sm:inline">列表</span>
            </button>
          </div>
        </div>
      </div>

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

      {/* 上限截断提示（无分页时明确告知当前范围） */}
      {!loading && !error && assets.length >= fetchedLimit && (
        <output
          data-testid="library-truncation-notice"
          className="flex items-center gap-2 rounded-xl border border-border/80 bg-hover/45 px-3.5 py-2 text-caption text-muted"
        >
          <Info size={14} className="shrink-0 text-faint" aria-hidden="true" />
          <span>
            {fetchedIsSearch
              ? `当前仅显示前 ${fetchedLimit} 条匹配结果，可通过更精确的关键词或筛选缩小范围。`
              : `当前仅显示最近 ${fetchedLimit} 条文件，可通过搜索或筛选缩小范围。`}
          </span>
        </output>
      )}

      {/* 主内容区 */}
      {loading ? (
        <div className="py-2">
          <ListSkeleton rows={6} />
        </div>
      ) : filteredAssets.length === 0 ? (
        <div
          data-testid="library-empty-state"
          className="rounded-2xl border border-border bg-surface py-4"
        >
          <EmptyState
            icon={FolderOpen}
            title={hasActiveFilter ? "没有匹配的文件" : "资料库还是空的"}
            hint={
              hasActiveFilter
                ? "尝试更换搜索关键词，或切换来源与文件分类筛选条件。"
                : "点击「上传文件」添加参考资料，或在会话中让助手生成报告、图表、网页与代码，所有文件都会自动沉淀到这里。"
            }
            action={
              hasActiveFilter ? (
                <Button variant="secondary" size="sm" onClick={clearAllFilters}>
                  清除筛选
                </Button>
              ) : (
                <div className="flex flex-wrap items-center justify-center gap-2">
                  <Button
                    variant="secondary"
                    size="sm"
                    loading={uploading}
                    onClick={() => uploadInputRef.current?.click()}
                  >
                    {!uploading && <Upload size={14} aria-hidden="true" />}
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
                    >
                      <Sparkles size={14} aria-hidden="true" />
                      新建会话
                    </Button>
                  )}
                </div>
              )
            }
          />
        </div>
      ) : effectiveViewMode === "list" ? (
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
                      project={asset.projectId ? (projectMap.get(asset.projectId) ?? null) : null}
                      showUnassignedProject={showUnassignedProjectBadge}
                      pinning={pinningIds.has(asset.id)}
                      mutating={mutatingIds.has(asset.id)}
                      onPreview={(a) => setPreviewAsset(a)}
                      onCopyPath={(a) => void handleCopyPath(a)}
                      onQuoteInChat={canQuoteInChat ? handleQuoteInChat : undefined}
                      onQuoteInNewChat={onAttachAssetToChat ? handleQuoteInNewChat : undefined}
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
            className="grid grid-cols-2 gap-3 sm:gap-3.5 md:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5"
          >
            {filteredAssets.map((asset) => (
              <LibraryGridCard
                key={asset.id}
                asset={asset}
                category={classifyAssetCategory(asset)}
                galleryMode={categoryFilter === "image"}
                sessionTitle={asset.sessionId ? sessionTitleMap.get(asset.sessionId) : undefined}
                project={asset.projectId ? (projectMap.get(asset.projectId) ?? null) : null}
                showUnassignedProject={showUnassignedProjectBadge}
                pinning={pinningIds.has(asset.id)}
                mutating={mutatingIds.has(asset.id)}
                onPreview={(a) => setPreviewAsset(a)}
                onCopyPath={(a) => void handleCopyPath(a)}
                onQuoteInChat={canQuoteInChat ? handleQuoteInChat : undefined}
                onQuoteInNewChat={onAttachAssetToChat ? handleQuoteInNewChat : undefined}
                onOpenSession={onOpenSession}
                onTogglePin={(a) => void handleTogglePin(a)}
                onRename={(a) => void handleRename(a)}
                onDelete={(a) => void handleDelete(a)}
              />
            ))}
          </div>
        )}

      <AssetPreviewModal
        asset={previewAsset}
        project={previewAsset?.projectId ? (projectMap.get(previewAsset.projectId) ?? null) : null}
        mutating={previewAsset ? mutatingIds.has(previewAsset.id) : false}
        onClose={() => setPreviewAsset(null)}
        onQuoteInChat={canQuoteInChat ? handleQuoteInChat : undefined}
        onCopyPath={(a) => void handleCopyPath(a)}
        onRename={(a) => void handleRename(a)}
        onDelete={(a) => void handleDelete(a)}
      />
      {promptEl}
      {confirmEl}
    </WorkspacePageShell>
  );
}

export default LibraryWorkspaceView;
