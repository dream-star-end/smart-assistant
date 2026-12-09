import { History } from "lucide-react";
import { useEffect, useRef } from "react";
import { PROJECT_COLORS } from "../../lib/projectColors";
import { DEFAULT_TEXT_PREVIEW_MAX_BYTES } from "../../lib/projectAssetsTextPreview";
import type { ProjectAsset } from "../../lib/types";
import { cn } from "../../lib/utils";
import { useToast } from "../ui";
import { extractAssetExtension, resolveAssetSources } from "./LibraryFileVisual";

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
export type ViewMode = "list" | "grid";

export const CATEGORY_TABS: ReadonlyArray<{ id: LibraryCategory; label: string }> = [
  { id: "all", label: "全部" },
  { id: "document", label: "文档与 PDF" },
  { id: "image", label: "图片" },
  { id: "code", label: "代码与网页" },
  { id: "spreadsheet", label: "表格数据" },
  { id: "media", label: "音视频" },
  { id: "other", label: "其他" },
];

export const SOURCE_OPTIONS: ReadonlyArray<{ id: LibrarySourceFilter; label: string }> = [
  { id: "all", label: "全部" },
  { id: "output", label: "会话产出" },
  { id: "upload", label: "用户上传" },
];

export function formatAssetSourceLabel(asset: Pick<ProjectAsset, "source" | "sessionId">): string {
  if (asset.source === "output") return "会话产出";
  return asset.sessionId ? "对话发送" : "手动上传";
}

const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "gif", "webp", "svg", "avif", "bmp", "ico", "heic"]);
const MEDIA_EXTS = new Set(["mp4", "webm", "mov", "mkv", "avi", "m4v", "mp3", "wav", "ogg", "m4a", "flac", "aac"]);
const SPREADSHEET_EXTS = new Set(["csv", "tsv", "xls", "xlsx", "ods", "xlsm", "parquet"]);
const DOCUMENT_EXTS = new Set(["pdf", "doc", "docx", "md", "markdown", "txt", "rtf", "ppt", "pptx", "epub", "tex", "org"]);
const CODE_EXTS = new Set([
  "html", "htm", "css", "scss", "less", "js", "mjs", "cjs", "jsx", "ts", "tsx",
  "py", "go", "rs", "java", "kt", "swift", "c", "cpp", "cc", "h", "hpp",
  "sh", "bash", "zsh", "json", "yaml", "yml", "toml", "xml", "sql",
  "vue", "svelte", "astro", "dockerfile", "graphql",
]);

export const MAX_TEXT_PREVIEW_BYTES = DEFAULT_TEXT_PREVIEW_MAX_BYTES;
export const LIBRARY_LIST_LIMIT = 200;
export const LIBRARY_SEARCH_LIMIT = 50;
export const MENU_ITEM_TOUCH_CLASS = "[@media(hover:none)]:min-h-11";

const TEXT_PREVIEW_EXTS = new Set([
  "md", "markdown", "mdx", "txt", "log", "csv", "tsv", "json", "yaml", "yml",
  "toml", "xml", "sql", "ini", "env", "conf", "tex", "org", ...CODE_EXTS,
]);

const CODE_MIMES = new Set([
  "text/html", "text/css", "application/json", "application/javascript",
  "text/javascript", "application/typescript", "application/xml", "text/xml", "text/x-python",
]);

const DOCUMENT_MIMES = new Set(["application/pdf", "text/markdown", "text/plain"]);

const VIEW_MODE_STORAGE_KEY = "oc:library:view-mode";

export function readStoredViewMode(): ViewMode {
  try {
    const raw = window.localStorage.getItem(VIEW_MODE_STORAGE_KEY);
    if (raw === "grid" || raw === "list") return raw;
  } catch {
    // ignore storage access errors
  }
  return "list";
}

export function writeStoredViewMode(mode: ViewMode): void {
  try {
    window.localStorage.setItem(VIEW_MODE_STORAGE_KEY, mode);
  } catch {
    // ignore storage access errors
  }
}

export function isMarkdownAsset(asset: Pick<ProjectAsset, "mime" | "name">): boolean {
  const mime = (asset.mime ?? "").toLowerCase().trim();
  const ext = extractAssetExtension(asset.name);
  return mime === "text/markdown" || ext === "md" || ext === "markdown" || ext === "mdx";
}

export function isTextPreviewableAsset(asset: Pick<ProjectAsset, "mime" | "name">): boolean {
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

function isSpreadsheetMime(mime: string): boolean {
  return (
    mime === "text/csv" ||
    mime === "text/tab-separated-values" ||
    mime.includes("spreadsheet") ||
    mime.includes("ms-excel")
  );
}

function isDocumentMime(mime: string): boolean {
  return (
    DOCUMENT_MIMES.has(mime) ||
    mime.includes("wordprocessingml") ||
    mime.includes("presentationml") ||
    mime.includes("msword") ||
    mime.includes("ms-powerpoint")
  );
}

export function classifyAssetCategory(
  asset: Pick<ProjectAsset, "mime" | "name">,
): Exclude<LibraryCategory, "all"> {
  const mime = (asset.mime ?? "").toLowerCase().trim();
  const ext = extractAssetExtension(asset.name);

  if (mime.startsWith("image/") || IMAGE_EXTS.has(ext)) return "image";
  if (mime.startsWith("video/") || mime.startsWith("audio/") || MEDIA_EXTS.has(ext)) return "media";
  if (isSpreadsheetMime(mime) || SPREADSHEET_EXTS.has(ext)) return "spreadsheet";
  if (CODE_MIMES.has(mime) || CODE_EXTS.has(ext)) return "code";
  if (isDocumentMime(mime) || DOCUMENT_EXTS.has(ext)) return "document";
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

function resolveDateBucket(
  d: Date,
  todayStart: number,
  yesterdayStart: number,
  currentYear: number,
): { key: string; label: string } {
  const dayStart = startOfLocalDay(d);
  if (dayStart >= todayStart) return { key: "today", label: "今天" };
  if (dayStart >= yesterdayStart) return { key: "yesterday", label: "昨天" };
  const key = `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
  const label =
    d.getFullYear() === currentYear
      ? `${d.getMonth() + 1}月${d.getDate()}日`
      : `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`;
  return { key, label };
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
    const { key, label } = resolveDateBucket(new Date(ms || now.getTime()), todayStart, yesterdayStart, currentYear);
    const existing = groups.get(key);
    if (existing) existing.items.push(asset);
    else groups.set(key, { key, label, items: [asset] });
  }
  return Array.from(groups.values());
}

export function formatTimeHm(ts: number): string {
  const ms = normalizeTimestampMs(ts);
  if (!ms) return "";
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return "";
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

export function resolveAssetSrc(asset: ProjectAsset): string | null {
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

export function ProjectOwnershipBadge({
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

/** 多版本产出物轻量徽标：当 versionCount > 1 时显示，点击打开版本历史抽屉/弹窗。 */
export function VersionCountBadge({
  versionCount,
  assetName,
  onClick,
  className,
}: {
  versionCount?: number;
  assetName: string;
  onClick?: () => void;
  className?: string;
}) {
  if (!versionCount || versionCount <= 1) return null;
  return (
    <button
      type="button"
      data-testid="library-version-badge"
      onClick={onClick}
      disabled={!onClick}
      title={`共 ${versionCount} 个版本，点击查看历史`}
      aria-label={`查看 ${assetName} 版本历史（共 ${versionCount} 版）`}
      className={cn(
        "inline-flex shrink-0 items-center gap-1 rounded-full border border-accent/30 bg-accent-soft/60 px-2 py-0.5 text-micro font-medium tabular-nums text-accent transition-colors hover:bg-accent-soft focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default",
        className,
      )}
    >
      <History size={10} aria-hidden="true" />
      <span>v{versionCount}</span>
    </button>
  );
}

export function useDownloadErrorToast(phase: "idle" | "downloading" | "error") {
  const toast = useToast();
  const prevPhaseRef = useRef(phase);

  useEffect(() => {
    if (phase === "error" && prevPhaseRef.current !== "error") {
      toast("下载失败，请稍后重试", "error");
    }
    prevPhaseRef.current = phase;
  }, [phase, toast]);
}
