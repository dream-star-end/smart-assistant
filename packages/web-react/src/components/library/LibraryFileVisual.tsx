import {
  Clapperboard,
  FileArchive,
  FileCode2,
  FileSpreadsheet,
  Image as ImageIcon,
  Music,
  Presentation,
} from "lucide-react";
import { type ReactElement, useEffect, useRef, useState } from "react";
import { appendThumbnailWidth } from "../../lib/chat/imageBytes";
import { needsSignedSrc } from "../../lib/chat/media";
import type { ProjectAsset } from "../../lib/types";
import { cn } from "../../lib/utils";
import { useSignedSrc } from "../../hooks/useSignedMedia";

export type AssetVisualCategory =
  | "document"
  | "image"
  | "code"
  | "spreadsheet"
  | "media"
  | "other";

export type AssetVisualLike = Pick<ProjectAsset, "mime" | "name"> & {
  source?: ProjectAsset["source"];
  url?: string | null;
  containerPath?: string | null;
};

const IMAGE_EXTS = new Set([
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "svg",
  "avif",
  "bmp",
  "ico",
  "heic",
]);
const VIDEO_EXTS = new Set(["mp4", "webm", "mov", "mkv", "avi", "m4v", "ogv"]);
const AUDIO_EXTS = new Set(["mp3", "wav", "ogg", "m4a", "flac", "aac"]);
const SPREADSHEET_EXTS = new Set(["csv", "tsv", "xls", "xlsx", "ods", "xlsm", "parquet"]);
const PRESENTATION_EXTS = new Set(["ppt", "pptx", "key"]);
const ARCHIVE_EXTS = new Set(["zip", "tar", "gz", "tgz", "7z", "rar", "bz2", "xz"]);
const RICH_PAGE_EXTS = new Set(["md", "markdown", "mdx", "html", "htm"]);
const PLAIN_DOC_EXTS = new Set(["txt", "doc", "docx", "rtf", "epub", "tex", "org", "log"]);
const CONFIG_EXTS = new Set(["json", "yaml", "yml", "toml", "xml", "ini", "env", "conf"]);

export function extractAssetExtension(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? name;
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return "";
  return base.slice(dot + 1).toLowerCase();
}

export function isPdfAsset(asset: Pick<ProjectAsset, "mime" | "name">): boolean {
  const mime = (asset.mime ?? "").toLowerCase().trim();
  return mime === "application/pdf" || extractAssetExtension(asset.name) === "pdf";
}

export function isImageAsset(asset: Pick<ProjectAsset, "mime" | "name">): boolean {
  const mime = (asset.mime ?? "").toLowerCase().trim();
  return mime.startsWith("image/") || IMAGE_EXTS.has(extractAssetExtension(asset.name));
}

export function isVideoAsset(asset: Pick<ProjectAsset, "mime" | "name">): boolean {
  const mime = (asset.mime ?? "").toLowerCase().trim();
  return mime.startsWith("video/") || VIDEO_EXTS.has(extractAssetExtension(asset.name));
}

export function isAudioAsset(asset: Pick<ProjectAsset, "mime" | "name">): boolean {
  const mime = (asset.mime ?? "").toLowerCase().trim();
  return mime.startsWith("audio/") || AUDIO_EXTS.has(extractAssetExtension(asset.name));
}

export function resolveAssetSources(
  asset: Pick<AssetVisualLike, "source" | "url" | "containerPath">,
): { primary: string | null; fallback: string | null } {
  const url = asset.url?.trim() || null;
  const containerPath = asset.containerPath?.trim() || null;
  const primary = asset.source === "output" ? url || containerPath : containerPath || url;
  const secondary = asset.source === "output" ? containerPath : url;
  const fallback = secondary && secondary !== primary ? secondary : null;
  return { primary, fallback };
}

export function formatFileKindLabel(
  asset: Pick<ProjectAsset, "mime" | "name">,
  category?: AssetVisualCategory,
): string {
  const ext = extractAssetExtension(asset.name);
  const mime = (asset.mime ?? "").toLowerCase().trim();

  if (isPdfAsset(asset)) return "PDF 文档";
  if (isImageAsset(asset)) {
    if (ext === "jpg" || ext === "jpeg") return "JPEG 图片";
    if (ext) return `${ext.toUpperCase()} 图片`;
    return "图片";
  }
  if (isVideoAsset(asset)) {
    if (ext === "mp4" || ext === "m4v" || mime === "video/mp4") return "MPEG-4 影片";
    if (ext) return `${ext.toUpperCase()} 视频`;
    return "视频文件";
  }
  if (isAudioAsset(asset)) {
    if (ext) return `${ext.toUpperCase()} 音频`;
    return "音频文件";
  }
  if (ext === "md" || ext === "markdown" || ext === "mdx" || mime === "text/markdown") {
    return "Markdown 页面";
  }
  if (ext === "html" || ext === "htm" || mime === "text/html") return "网页页面";
  if (ext === "txt" || ext === "log" || mime === "text/plain") return "纯文本";
  if (ext === "doc" || ext === "docx" || mime.includes("wordprocessingml") || mime.includes("msword")) {
    return "Word 文档";
  }
  if (PRESENTATION_EXTS.has(ext) || mime.includes("presentationml") || mime.includes("ms-powerpoint")) {
    return "演示文稿";
  }
  if (ext === "csv" || ext === "tsv" || mime === "text/csv") return "CSV 表格";
  if (SPREADSHEET_EXTS.has(ext) || mime.includes("spreadsheet") || mime.includes("ms-excel")) {
    return "表格文档";
  }
  if (ARCHIVE_EXTS.has(ext) || mime.includes("zip")) return "压缩包";
  if (CONFIG_EXTS.has(ext)) return `${ext.toUpperCase()} 配置`;
  if (category === "code" && ext) return `${ext.toUpperCase()} 代码`;
  if (category === "document") return "文档";
  return ext ? `${ext.toUpperCase()} 文件` : "文件";
}

/**
 * 解析图片缩略图 URL：自动经 MediaSignProvider 签名、追加服务端 ?w=640 WebP 缩略参数，
 * 并在主路径失效时自动回退至备用路径（url ↔ containerPath）。
 */
export function useAssetThumbnailUrl(
  asset: Pick<AssetVisualLike, "source" | "url" | "containerPath">,
  enabled: boolean,
): {
  thumbUrl: string | null;
  fullUrl: string | null;
  failed: boolean;
  handleImgError: () => void;
} {
  const { primary, fallback } = resolveAssetSources(asset);
  const [useFallback, setUseFallback] = useState(false);
  const [resignedPrimary, setResignedPrimary] = useState(false);
  const [resignedFallback, setResignedFallback] = useState(false);
  const [failed, setFailed] = useState(false);

  const sources = useRef({ primary, fallback, enabled });
  useEffect(() => {
    const last = sources.current;
    if (last.primary === primary && last.fallback === fallback && last.enabled === enabled) return;
    sources.current = { primary, fallback, enabled };
    setUseFallback(false);
    setResignedPrimary(false);
    setResignedFallback(false);
    setFailed(false);
  }, [primary, fallback, enabled]);

  const activeSrc = enabled ? (useFallback ? fallback : primary) : null;
  const { url: signedUrl, onError: resign } = useSignedSrc(activeSrc);

  const previousUrl = useRef(signedUrl);
  useEffect(() => {
    if (previousUrl.current !== signedUrl) setFailed(false);
    previousUrl.current = signedUrl;
  }, [signedUrl]);

  const handleImgError = () => {
    if (!useFallback && !resignedPrimary && primary && needsSignedSrc(primary)) {
      setResignedPrimary(true);
      resign();
      return;
    }
    if (!useFallback && fallback) {
      setUseFallback(true);
      return;
    }
    if (useFallback && !resignedFallback && fallback && needsSignedSrc(fallback)) {
      setResignedFallback(true);
      resign();
      return;
    }
    setFailed(true);
  };

  const thumbUrl = signedUrl ? appendThumbnailWidth(signedUrl, 640) : null;
  return { thumbUrl, fullUrl: signedUrl, failed, handleImgError };
}

/** 红底描边 PDF 专属图标（对应参考图白底内红色 PDF 纸页标识）。 */
function PdfOutlineGlyph({ size }: { size: number }): ReactElement {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      className="text-danger"
    >
      <path
        d="M6.5 3.5h7.1a2 2 0 0 1 1.42.59l3.39 3.39a2 2 0 0 1 .59 1.42v1.6M6.5 3.5A2 2 0 0 0 4.5 5.5v5m2-7v0"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M14 3.8v3.7a1.5 1.5 0 0 0 1.5 1.5h3.7"
        stroke="currentColor"
        strokeWidth="1.65"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <text
        x="12"
        y="19.2"
        textAnchor="middle"
        fill="currentColor"
        fontSize="7.4"
        fontWeight="700"
        letterSpacing="0.02em"
        fontFamily="ui-sans-serif, system-ui, -apple-system, sans-serif"
      >
        PDF
      </text>
    </svg>
  );
}

/** 蓝色折角文档图标（对应参考图白底内蓝色简洁折角文件）。 */
function FoldedDocGlyph({
  size,
  className = "text-info",
}: {
  size: number;
  className?: string;
}): ReactElement {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      className={className}
    >
      <path
        d="M7 3.75h6.75a2 2 0 0 1 1.41.59l3.5 3.5a2 2 0 0 1 .59 1.41v9A2.25 2.25 0 0 1 17 20.5H7a2.25 2.25 0 0 1-2.25-2.25V6A2.25 2.25 0 0 1 7 3.75Z"
        stroke="currentColor"
        strokeWidth="1.85"
        strokeLinejoin="round"
      />
      <path
        d="M14 4v3.5A1.5 1.5 0 0 0 15.5 9H19"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** 蓝色页面/笔记图标（圆角方框 + 三行文字线，对应参考图富文本页面图标）。 */
function RichPageGlyph({ size }: { size: number }): ReactElement {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      className="text-accent"
    >
      <rect
        x="4.5"
        y="4.25"
        width="15"
        height="15.5"
        rx="3.2"
        stroke="currentColor"
        strokeWidth="1.85"
      />
      <path
        d="M8.5 9.25h7M8.5 12.5h7M8.5 15.75h4.5"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinecap="round"
      />
    </svg>
  );
}

/** 纯语义图标字形（不带外框，可供白底方块与网格白底画布共用）。 */
export function LibraryFileGlyph({
  asset,
  category,
  size = 20,
}: {
  asset: Pick<ProjectAsset, "mime" | "name">;
  category?: AssetVisualCategory;
  size?: number;
}): ReactElement {
  const ext = extractAssetExtension(asset.name);
  const mime = (asset.mime ?? "").toLowerCase().trim();

  if (isPdfAsset(asset)) {
    return <PdfOutlineGlyph size={size} />;
  }
  if (isVideoAsset(asset)) {
    return (
      <Clapperboard
        size={size}
        strokeWidth={1.85}
        className="text-fg"
      />
    );
  }
  if (isAudioAsset(asset)) {
    return (
      <Music
        size={size}
        strokeWidth={1.85}
        className="text-accent"
      />
    );
  }
  if (isImageAsset(asset) || category === "image") {
    return (
      <ImageIcon
        size={size}
        strokeWidth={1.8}
        className="text-info"
      />
    );
  }
  if (
    category === "spreadsheet" ||
    SPREADSHEET_EXTS.has(ext) ||
    mime.includes("spreadsheet") ||
    mime.includes("ms-excel") ||
    mime === "text/csv"
  ) {
    return (
      <FileSpreadsheet
        size={size}
        strokeWidth={1.8}
        className="text-success"
      />
    );
  }
  if (
    PRESENTATION_EXTS.has(ext) ||
    mime.includes("presentationml") ||
    mime.includes("ms-powerpoint")
  ) {
    return (
      <Presentation
        size={size}
        strokeWidth={1.8}
        className="text-warning"
      />
    );
  }
  if (ARCHIVE_EXTS.has(ext) || mime.includes("zip")) {
    return (
      <FileArchive
        size={size}
        strokeWidth={1.8}
        className="text-warning"
      />
    );
  }
  if (RICH_PAGE_EXTS.has(ext) || mime === "text/markdown" || mime === "text/html") {
    return <RichPageGlyph size={size} />;
  }
  if (
    category === "document" ||
    PLAIN_DOC_EXTS.has(ext) ||
    mime === "text/plain" ||
    mime.includes("wordprocessingml") ||
    mime.includes("msword")
  ) {
    return <FoldedDocGlyph size={size} />;
  }
  if (category === "code") {
    return (
      <FileCode2
        size={size}
        strokeWidth={1.8}
        className="text-accent"
      />
    );
  }
  return <FoldedDocGlyph size={size} className="text-faint" />;
}

const TILE_SIZE_MAP = {
  xs: { box: "size-7 rounded-lg", glyph: 15 },
  sm: { box: "size-9 rounded-lg", glyph: 18 },
  md: { box: "size-10 rounded-lg", glyph: 20 },
  lg: { box: "size-11 rounded-xl", glyph: 22 },
} as const;

/**
 * 资料库白底圆角方块图标（亮色纯白底 + 细描边微阴影；图片类直接展示真实缩略图）。
 */
export function LibraryFileTile({
  asset,
  category,
  size = "md",
  showImageThumb = true,
  className,
}: {
  asset: AssetVisualLike;
  category?: AssetVisualCategory;
  size?: keyof typeof TILE_SIZE_MAP;
  showImageThumb?: boolean;
  className?: string;
}): ReactElement {
  const isImage = isImageAsset(asset) || category === "image";
  const wantThumb = showImageThumb && isImage;
  const { thumbUrl, failed, handleImgError } = useAssetThumbnailUrl(asset, wantThumb);
  const spec = TILE_SIZE_MAP[size];

  if (wantThumb && thumbUrl && !failed) {
    return (
      <span
        data-icon-surface="white"
        data-testid="library-file-image-thumb"
        className={cn(
          "relative inline-flex shrink-0 items-center justify-center overflow-hidden border border-black/[0.08] bg-white shadow-[0_1px_2px_rgba(0,0,0,0.04)] dark:border-white/[0.11] dark:bg-surface dark:shadow-[0_1px_2px_rgba(0,0,0,0.28)]",
          spec.box,
          className,
        )}
      >
        <img
          src={thumbUrl}
          alt={asset.name}
          loading="lazy"
          decoding="async"
          onError={handleImgError}
          className="h-full w-full object-cover"
        />
      </span>
    );
  }

  return (
    <span
      aria-hidden="true"
      data-icon-surface="white"
      className={cn(
        "inline-flex shrink-0 items-center justify-center border border-black/[0.08] bg-white shadow-[0_1px_2px_rgba(0,0,0,0.04)] dark:border-white/[0.11] dark:bg-surface dark:shadow-[0_1px_2px_rgba(0,0,0,0.28)]",
        spec.box,
        className,
      )}
    >
      <LibraryFileGlyph asset={asset} category={category} size={spec.glyph} />
    </span>
  );
}
