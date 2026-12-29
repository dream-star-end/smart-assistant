import {
  Copy,
  Download,
  ExternalLink,
  FolderOpen,
  History,
  MessageSquareQuote,
  MoreHorizontal,
  Pencil,
  Pin,
  RefreshCw,
  Sparkles,
  Star,
  Trash2,
} from "lucide-react";
import { memo } from "react";
import { useDeveloperMode } from "../../lib/developerMode";
import type { ProjectAsset } from "../../lib/types";
import { formatBytes } from "../../lib/chat/download";
import { cn } from "../../lib/utils";
import { useSignedDownload } from "../chat/media";
import {
  Checkbox,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  IconButton,
  Spinner,
} from "../ui";
import {
  extractAssetExtension,
  formatFileKindLabel,
  isPdfAsset,
  isVideoAsset,
  LibraryFileGlyph,
  LibraryFileTile,
  resolveAssetSources,
  useAssetThumbnailUrl,
} from "./LibraryFileVisual";
import {
  formatAssetSourceLabel,
  formatTimeHm,
  type LibraryCategory,
  type LibraryProjectOption,
  MENU_ITEM_TOUCH_CLASS,
  ProjectOwnershipBadge,
  resolveAssetSrc,
  useDownloadErrorToast,
  VersionCountBadge,
} from "./libraryUtils";

function ImageCardPreview({
  asset,
  category,
  aspectClass,
  onPreview,
}: {
  asset: ProjectAsset;
  category: Exclude<LibraryCategory, "all">;
  aspectClass: string;
  onPreview: (asset: ProjectAsset) => void;
}) {
  const { primary } = resolveAssetSources(asset);
  const { thumbUrl, failed, handleImgError } = useAssetThumbnailUrl(asset, true);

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
        <div aria-hidden="true" className="h-full w-full animate-pulse bg-hover/65" />
      ) : (
        <div className="flex flex-col items-center gap-1.5 text-faint">
          <LibraryFileGlyph asset={asset} category={category} size={34} />
        </div>
      )}
    </button>
  );
}

function VideoCardPreview({
  asset,
  aspectClass,
  onPreview,
}: {
  asset: ProjectAsset;
  aspectClass: string;
  onPreview: (asset: ProjectAsset) => void;
}) {
  const ext = (extractAssetExtension(asset.name) || "VIDEO").toUpperCase();
  return (
    <button
      type="button"
      onClick={() => onPreview(asset)}
      className={cn(
        "group/preview relative flex w-full items-center justify-center overflow-hidden bg-gradient-to-b from-[var(--brand-obsidian-top)] to-[var(--brand-obsidian-bottom)] outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
        aspectClass,
      )}
      aria-label={`打开 ${asset.name}`}
    >
      <span
        aria-hidden="true"
        className="flex size-12 items-center justify-center rounded-full border-2 border-white/90 bg-black/25 text-white shadow-sm backdrop-blur-[2px] transition-transform duration-200 group-hover/preview:scale-105"
      >
        <svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true" className="size-5 translate-x-[1.5px]">
          <title>播放视频</title>
          <path d="M4.5 3.1a.8.8 0 0 1 1.24-.67l7.3 4.9a.8.8 0 0 1 0 1.34l-7.3 4.9A.8.8 0 0 1 4.5 12.9V3.1Z" />
        </svg>
      </span>
      <span className="pointer-events-none absolute bottom-2 right-2 rounded-md bg-black/50 px-1.5 py-0.5 font-mono text-micro font-medium text-white/90 backdrop-blur-xs">
        {ext}
      </span>
    </button>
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
  const aspectClass = galleryMode ? "aspect-[4/3]" : "aspect-[16/11]";
  if (category === "image") {
    return <ImageCardPreview asset={asset} category={category} aspectClass={aspectClass} onPreview={onPreview} />;
  }
  if (isVideoAsset(asset)) {
    return <VideoCardPreview asset={asset} aspectClass={aspectClass} onPreview={onPreview} />;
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
          "group/preview relative flex w-full flex-col justify-start overflow-hidden bg-surface px-3.5 py-3 text-left transition-colors hover:bg-hover/60 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring dark:hover:bg-hover/35",
          aspectClass,
        )}
        aria-label={`打开 ${asset.name}`}
      >
        <p className="line-clamp-6 whitespace-pre-wrap break-words text-caption leading-[1.55] text-muted">
          {excerptText}
        </p>
        <span aria-hidden="true" className="pointer-events-none absolute inset-x-0 bottom-0 h-6 bg-gradient-to-t from-surface to-transparent" />
      </button>
    );
  }

  return (
    <button
      type="button"
      onClick={() => onPreview(asset)}
      className={cn(
        "group/preview relative flex w-full items-center justify-center overflow-hidden bg-surface transition-colors hover:bg-hover/60 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring dark:hover:bg-hover/35",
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

type MenuProps = {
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
  onOpenSession?: (sessionId: string) => void | Promise<void>;
  onOpenVersions?: (asset: ProjectAsset) => void;
  onTogglePin: (asset: ProjectAsset) => void;
  onRename: (asset: ProjectAsset) => void;
  onDelete: (asset: ProjectAsset) => void;
};

function LibraryAssetMenuItems(p: MenuProps) {
  const hasVersions = (p.asset.versionCount ?? 0) > 1 && Boolean(p.onOpenVersions);
  return (
    <>
      <DropdownMenuItem disabled={!p.src} onSelect={() => p.onPreview(p.asset)} className={MENU_ITEM_TOUCH_CLASS}>
        <ExternalLink size={14} className="mr-2 text-muted" />
        预览 / 打开
      </DropdownMenuItem>
      <DropdownMenuItem disabled={!p.src} onSelect={p.onDownload} className={MENU_ITEM_TOUCH_CLASS}>
        <Download size={14} className="mr-2 text-muted" />
        下载文件
      </DropdownMenuItem>
      <DropdownMenuItem disabled={!p.pathValue} onSelect={() => p.onCopyPath(p.asset)} className={MENU_ITEM_TOUCH_CLASS}>
        <Copy size={14} className="mr-2 text-muted" />
        复制路径
      </DropdownMenuItem>
      {p.onQuoteInChat && (
        <DropdownMenuItem onSelect={() => p.onQuoteInChat!(p.asset)} className={MENU_ITEM_TOUCH_CLASS}>
          <MessageSquareQuote size={14} className="mr-2 text-muted" />
          在对话中引用
        </DropdownMenuItem>
      )}
      {p.onQuoteInNewChat && (
        <DropdownMenuItem onSelect={() => p.onQuoteInNewChat!(p.asset)} className={MENU_ITEM_TOUCH_CLASS}>
          <Sparkles size={14} className="mr-2 text-muted" />
          新建会话并引用
        </DropdownMenuItem>
      )}
      {p.asset.sessionId && p.onOpenSession && (
        <DropdownMenuItem onSelect={() => void p.onOpenSession!(p.asset.sessionId!)} className={MENU_ITEM_TOUCH_CLASS}>
          <FolderOpen size={14} className="mr-2 text-muted" />
          定位原会话
        </DropdownMenuItem>
      )}
      {hasVersions && (
        <DropdownMenuItem onSelect={() => p.onOpenVersions!(p.asset)} className={MENU_ITEM_TOUCH_CLASS}>
          <History size={14} className="mr-2 text-muted" />
          版本历史（{p.asset.versionCount}）
        </DropdownMenuItem>
      )}
      <DropdownMenuSeparator />
      <DropdownMenuItem disabled={p.pinning} onSelect={() => p.onTogglePin(p.asset)} className={MENU_ITEM_TOUCH_CLASS}>
        <Pin size={14} className="mr-2 text-muted" />
        {p.asset.pinned ? "取消置顶常用" : "置顶常用"}
      </DropdownMenuItem>
      <DropdownMenuItem disabled={p.mutating} onSelect={() => p.onRename(p.asset)} className={MENU_ITEM_TOUCH_CLASS}>
        <Pencil size={14} className="mr-2 text-muted" />
        重命名
      </DropdownMenuItem>
      <DropdownMenuSeparator />
      <DropdownMenuItem destructive disabled={p.mutating} onSelect={() => p.onDelete(p.asset)} className={MENU_ITEM_TOUCH_CLASS}>
        <Trash2 size={14} className="mr-2" />
        删除文件
      </DropdownMenuItem>
    </>
  );
}

function DownloadActionButton({
  assetName,
  phase,
  iconSize,
  onStart,
  onCancel,
}: {
  assetName: string;
  phase: "idle" | "downloading" | "error";
  iconSize: number;
  onStart: () => void;
  onCancel: () => void;
}) {
  const isDownloading = phase === "downloading";
  const isError = phase === "error";
  return (
    <IconButton
      aria-label={isDownloading ? "取消下载" : isError ? `重试下载 ${assetName}` : `下载 ${assetName}`}
      title={isDownloading ? "取消下载" : isError ? "下载失败，点击重试" : "下载"}
      variant="ghost"
      size="sm"
      shape="square"
      onClick={() => (isDownloading ? onCancel() : onStart())}
      className={isError ? "text-danger hover:text-danger" : undefined}
    >
      {isDownloading ? <Spinner size={iconSize - 1} /> : isError ? <RefreshCw size={iconSize} /> : <Download size={iconSize} />}
    </IconButton>
  );
}

export interface AssetActionProps {
  asset: ProjectAsset;
  category: Exclude<LibraryCategory, "all">;
  sessionTitle?: string;
  project?: LibraryProjectOption | null;
  showUnassignedProject?: boolean;
  selectionMode?: boolean;
  selected?: boolean;
  onToggleSelect?: (assetId: string) => void;
  pinning: boolean;
  mutating?: boolean;
  onPreview: (asset: ProjectAsset) => void;
  onCopyPath: (asset: ProjectAsset) => void;
  onQuoteInChat?: (asset: ProjectAsset) => void;
  onQuoteInNewChat?: (asset: ProjectAsset) => void;
  onOpenSession?: (sessionId: string) => void | Promise<void>;
  onOpenVersions?: (asset: ProjectAsset) => void;
  onTogglePin: (asset: ProjectAsset) => void;
  onRename: (asset: ProjectAsset) => void;
  onDelete: (asset: ProjectAsset) => void;
}

function SessionSourceLink({
  sessionId,
  sessionTitle,
  onOpenSession,
  testId,
  className,
}: {
  sessionId: string | null;
  sessionTitle?: string;
  onOpenSession?: (sessionId: string) => void | Promise<void>;
  testId?: string;
  className?: string;
}) {
  if (!sessionId) return null;
  const label = sessionTitle || "来源会话";
  if (onOpenSession) {
    return (
      <button
        type="button"
        data-testid={testId}
        onClick={() => void onOpenSession(sessionId)}
        title={sessionTitle ? `定位原会话：${sessionTitle}` : "定位原会话"}
        className={cn(
          "truncate rounded text-left text-muted hover:text-accent hover:underline outline-none focus-visible:ring-2 focus-visible:ring-ring",
          className,
        )}
      >
        {label}
      </button>
    );
  }
  return <span className={cn("truncate", className)}>{label}</span>;
}

function ListRowMetaContent({
  asset,
  category,
  sessionTitle,
  project,
  showUnassignedProject,
  onPreview,
  onOpenSession,
  onOpenVersions,
}: {
  asset: ProjectAsset;
  category: Exclude<LibraryCategory, "all">;
  sessionTitle?: string;
  project?: LibraryProjectOption | null;
  showUnassignedProject: boolean;
  onPreview: (asset: ProjectAsset) => void;
  onOpenSession?: (sessionId: string) => void | Promise<void>;
  onOpenVersions?: (asset: ProjectAsset) => void;
}) {
  const sizeLabel = formatBytes(asset.sizeBytes);
  const kindLabel = formatFileKindLabel(asset, category);
  const sourceLabel = formatAssetSourceLabel(asset);

  return (
    <div className="min-w-0 flex-1">
      <div className="flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          onClick={() => onPreview(asset)}
          className="max-w-full truncate rounded text-left text-body font-medium text-fg hover:underline outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          {asset.name}
        </button>
        {asset.pinned && (
          <span className="inline-flex shrink-0 items-center gap-0.5 rounded-full bg-warning-soft px-1.5 py-0.5 text-micro font-medium text-warning" title="已置顶为常用资料">
            <Star size={10} className="fill-current" aria-hidden="true" />
            常用
          </span>
        )}
        <VersionCountBadge versionCount={asset.versionCount} assetName={asset.name} onClick={onOpenVersions ? () => onOpenVersions(asset) : undefined} />
        <ProjectOwnershipBadge project={project} showUnassigned={showUnassignedProject && !asset.projectId} />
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
        {asset.sessionId && (
          <>
            <span aria-hidden="true">·</span>
            <SessionSourceLink sessionId={asset.sessionId} sessionTitle={sessionTitle} onOpenSession={onOpenSession} testId="library-row-session-link" className="max-w-full sm:max-w-[220px]" />
          </>
        )}
        {!sessionTitle && asset.excerpt && (
          <>
            <span aria-hidden="true">·</span>
            <span className="max-w-full truncate sm:max-w-[260px]">{asset.excerpt}</span>
          </>
        )}
      </div>
    </div>
  );
}

function ListRowQuickActions({
  asset,
  src,
  pathValue,
  developerMode,
  downloadPhase,
  onStartDownload,
  onCancelDownload,
  onQuoteInChat,
  onCopyPath,
  onTogglePin,
  pinning,
}: {
  asset: ProjectAsset;
  src: string | null;
  pathValue: string | null;
  developerMode: boolean;
  downloadPhase: "idle" | "downloading" | "error";
  onStartDownload: () => void;
  onCancelDownload: () => void;
  onQuoteInChat?: (asset: ProjectAsset) => void;
  onCopyPath: (asset: ProjectAsset) => void;
  onTogglePin: (asset: ProjectAsset) => void;
  pinning: boolean;
}) {
  return (
    <div
      data-testid="library-row-quick-actions"
      className="hidden items-center gap-0.5 opacity-75 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100 sm:flex"
    >
      {onQuoteInChat && (
        <IconButton aria-label={`在对话中引用 ${asset.name}`} title="在对话中引用" variant="ghost" size="sm" shape="square" onClick={() => onQuoteInChat(asset)}>
          <MessageSquareQuote size={14} />
        </IconButton>
      )}
      {src && (
        <DownloadActionButton assetName={asset.name} phase={downloadPhase} iconSize={14} onStart={onStartDownload} onCancel={onCancelDownload} />
      )}
      {developerMode && pathValue && (
        <IconButton aria-label={`复制路径 ${asset.name}`} title="复制路径" variant="ghost" size="sm" shape="square" onClick={() => onCopyPath(asset)}>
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
  );
}

export const LibraryListRow = memo(function LibraryListRow(props: AssetActionProps) {
  const { asset, category, sessionTitle, project, showUnassignedProject = false, selectionMode = false, selected = false, onToggleSelect, pinning, mutating = false, onPreview, onCopyPath, onQuoteInChat, onQuoteInNewChat, onOpenSession, onOpenVersions, onTogglePin, onRename, onDelete } = props;
  const [developerMode] = useDeveloperMode();
  const src = resolveAssetSrc(asset);
  const { state, start, cancel } = useSignedDownload(src, asset.name);
  useDownloadErrorToast(state.phase);
  const timeLabel = formatTimeHm(asset.updatedAt || asset.createdAt);
  const pathValue = asset.containerPath || asset.url;

  return (
    <li
      data-testid="library-list-row"
      data-asset-id={asset.id}
      className={cn(
        "group flex min-w-0 items-center justify-between gap-3 border-b border-border/60 py-3 transition-colors last:border-b-0 hover:bg-hover/40 sm:rounded-xl sm:border-b-0 sm:px-2.5 sm:hover:bg-hover/55",
        selected && "bg-accent-soft/35 ring-1 ring-inset ring-accent/40",
      )}
    >
      <div className="flex min-w-0 flex-1 items-center gap-3.5">
        {selectionMode && (
          <Checkbox checked={selected} onChange={() => onToggleSelect?.(asset.id)} aria-label={`选择 ${asset.name}`} className="shrink-0" />
        )}
        <button
          type="button"
          onClick={() => onPreview(asset)}
          className="shrink-0 rounded-lg outline-none transition-transform duration-150 hover:scale-[1.03] focus-visible:ring-2 focus-visible:ring-ring"
          aria-label={`预览 ${asset.name}`}
        >
          <LibraryFileTile asset={asset} category={category} size="md" showImageThumb />
        </button>
        <ListRowMetaContent
          asset={asset}
          category={category}
          sessionTitle={sessionTitle}
          project={project}
          showUnassignedProject={showUnassignedProject}
          onPreview={onPreview}
          onOpenSession={onOpenSession}
          onOpenVersions={onOpenVersions}
        />
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
        <ListRowQuickActions
          asset={asset}
          src={src}
          pathValue={pathValue}
          developerMode={developerMode}
          downloadPhase={state.phase}
          onStartDownload={() => void start()}
          onCancelDownload={cancel}
          onQuoteInChat={onQuoteInChat}
          onCopyPath={onCopyPath}
          onTogglePin={onTogglePin}
          pinning={pinning}
        />
        {timeLabel && <span className="min-w-[42px] text-right text-caption tabular-nums text-faint">{timeLabel}</span>}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <IconButton aria-label={`${asset.name} 更多操作`} variant="ghost" size="sm" shape="square">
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
              onOpenVersions={onOpenVersions}
              onTogglePin={onTogglePin}
              onRename={onRename}
              onDelete={onDelete}
            />
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </li>
  );
});

function GridCardLeftActions({
  asset,
  src,
  pathValue,
  developerMode,
  downloadPhase,
  onStartDownload,
  onCancelDownload,
  onQuoteInChat,
  onCopyPath,
}: {
  asset: ProjectAsset;
  src: string | null;
  pathValue: string | null;
  developerMode: boolean;
  downloadPhase: "idle" | "downloading" | "error";
  onStartDownload: () => void;
  onCancelDownload: () => void;
  onQuoteInChat?: (asset: ProjectAsset) => void;
  onCopyPath: (asset: ProjectAsset) => void;
}) {
  return (
    <div className="flex min-w-0 items-center gap-0.5">
      {onQuoteInChat && (
        <IconButton aria-label={`在对话中引用 ${asset.name}`} title="在对话中引用" variant="ghost" size="sm" shape="square" onClick={() => onQuoteInChat(asset)} className={src ? "hidden sm:inline-flex" : undefined}>
          <MessageSquareQuote size={13} />
        </IconButton>
      )}
      {src && <DownloadActionButton assetName={asset.name} phase={downloadPhase} iconSize={13} onStart={onStartDownload} onCancel={onCancelDownload} />}
      {developerMode && pathValue && (
        <IconButton aria-label={`复制路径 ${asset.name}`} title="复制路径" variant="ghost" size="sm" shape="square" onClick={() => onCopyPath(asset)} className="hidden sm:inline-flex">
          <Copy size={13} />
        </IconButton>
      )}
    </div>
  );
}

function GridCardActionBar(p: MenuProps & { developerMode: boolean; downloadPhase: "idle" | "downloading" | "error"; onCancelDownload: () => void }) {
  return (
    <div className="flex items-center justify-between gap-0.5 pt-1 text-faint opacity-80 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100">
      <GridCardLeftActions
        asset={p.asset}
        src={p.src}
        pathValue={p.pathValue}
        developerMode={p.developerMode}
        downloadPhase={p.downloadPhase}
        onStartDownload={p.onDownload}
        onCancelDownload={p.onCancelDownload}
        onQuoteInChat={p.onQuoteInChat}
        onCopyPath={p.onCopyPath}
      />
      <div className="flex shrink-0 items-center gap-0.5">
        {p.asset.sessionId && p.onOpenSession && (
          <IconButton aria-label={`定位原会话 ${p.asset.name}`} title="定位原会话" variant="ghost" size="sm" shape="square" onClick={() => void p.onOpenSession!(p.asset.sessionId!)} className="hidden sm:inline-flex">
            <FolderOpen size={13} />
          </IconButton>
        )}
        <IconButton
          aria-label={p.asset.pinned ? `取消置顶 ${p.asset.name}` : `置顶常用 ${p.asset.name}`}
          title={p.asset.pinned ? "取消置顶" : "置顶常用"}
          variant="ghost"
          size="sm"
          shape="square"
          disabled={p.pinning}
          onClick={() => p.onTogglePin(p.asset)}
          className={cn("hidden sm:inline-flex", p.asset.pinned && "text-warning")}
        >
          <Star size={13} className={p.asset.pinned ? "fill-current" : undefined} />
        </IconButton>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <IconButton aria-label={`${p.asset.name} 更多操作`} title="更多操作" variant="ghost" size="sm" shape="square">
              <MoreHorizontal size={14} />
            </IconButton>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-48">
            <LibraryAssetMenuItems {...p} />
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </div>
  );
}

function GridCardMetaBody({
  asset,
  category,
  sessionTitle,
  project,
  showUnassignedProject,
  onPreview,
  onOpenSession,
  onOpenVersions,
}: {
  asset: ProjectAsset;
  category: Exclude<LibraryCategory, "all">;
  sessionTitle?: string;
  project?: LibraryProjectOption | null;
  showUnassignedProject: boolean;
  onPreview: (asset: ProjectAsset) => void;
  onOpenSession?: (sessionId: string) => void | Promise<void>;
  onOpenVersions?: (asset: ProjectAsset) => void;
}) {
  const sizeLabel = formatBytes(asset.sizeBytes);
  const kindLabel = formatFileKindLabel(asset, category);
  const hasBadges = Boolean(project) || (showUnassignedProject && !asset.projectId) || (asset.versionCount ?? 0) > 1;

  return (
    <div className="min-w-0">
      <div className="flex items-start justify-between gap-1.5">
        <button
          type="button"
          onClick={() => onPreview(asset)}
          className="truncate rounded text-left text-body font-medium text-fg hover:underline outline-none focus-visible:ring-2 focus-visible:ring-ring"
          title={asset.name}
        >
          {asset.name}
        </button>
        {asset.pinned && <Star size={13} className="mt-0.5 shrink-0 fill-current text-warning" aria-label="常用文件" />}
      </div>
      <div className="mt-0.5 flex min-w-0 items-center gap-1 text-caption text-faint">
        <span className="truncate">
          {kindLabel}
          {sizeLabel ? ` · ${sizeLabel}` : ""}
        </span>
        {asset.sessionId && (
          <>
            <span aria-hidden="true" className="shrink-0">·</span>
            <SessionSourceLink sessionId={asset.sessionId} sessionTitle={sessionTitle} onOpenSession={onOpenSession} testId="library-card-session-link" className="min-w-0" />
          </>
        )}
      </div>
      {hasBadges && (
        <div className="mt-1.5 flex flex-wrap items-center gap-1">
          <ProjectOwnershipBadge project={project} showUnassigned={showUnassignedProject && !asset.projectId} />
          <VersionCountBadge versionCount={asset.versionCount} assetName={asset.name} onClick={onOpenVersions ? () => onOpenVersions(asset) : undefined} />
        </div>
      )}
    </div>
  );
}

export const LibraryGridCard = memo(function LibraryGridCard(props: AssetActionProps & { galleryMode?: boolean }) {
  const { asset, category, galleryMode = false, sessionTitle, project, showUnassignedProject = false, selectionMode = false, selected = false, onToggleSelect, pinning, mutating = false, onPreview, onCopyPath, onQuoteInChat, onQuoteInNewChat, onOpenSession, onOpenVersions, onTogglePin, onRename, onDelete } = props;
  const [developerMode] = useDeveloperMode();
  const src = resolveAssetSrc(asset);
  const { state, start, cancel } = useSignedDownload(src, asset.name);
  useDownloadErrorToast(state.phase);
  const pathValue = asset.containerPath || asset.url;

  return (
    <article
      data-testid="library-grid-card"
      data-asset-id={asset.id}
      className={cn(
        "group relative flex min-w-0 flex-col overflow-hidden rounded-2xl border border-black/[0.07] bg-white shadow-[0_1px_3px_rgba(0,0,0,0.04)] transition-all duration-150 hover:border-black/[0.14] hover:shadow-[0_6px_20px_-6px_rgba(0,0,0,0.10)] dark:border-white/[0.09] dark:bg-surface dark:hover:border-white/[0.18]",
        selected && "border-accent ring-1 ring-accent/45",
      )}
    >
      {selectionMode && (
        <div className="absolute left-2 top-2 z-10 rounded-lg bg-surface/90 px-1.5 py-0.5 shadow-soft backdrop-blur-xs">
          <Checkbox checked={selected} onChange={() => onToggleSelect?.(asset.id)} aria-label={`选择 ${asset.name}`} />
        </div>
      )}
      <LibraryCardPreview asset={asset} category={category} galleryMode={galleryMode} onPreview={onPreview} />
      <div className="flex flex-1 flex-col justify-between gap-2 border-t border-black/[0.06] bg-white px-3 py-2.5 dark:border-white/[0.08] dark:bg-surface max-[379px]:gap-1.5 max-[379px]:px-2.5 max-[379px]:py-2 sm:px-3.5 sm:py-3">
        <GridCardMetaBody
          asset={asset}
          category={category}
          sessionTitle={sessionTitle}
          project={project}
          showUnassignedProject={showUnassignedProject}
          onPreview={onPreview}
          onOpenSession={onOpenSession}
          onOpenVersions={onOpenVersions}
        />
        <GridCardActionBar
          asset={asset}
          src={src}
          pathValue={pathValue}
          developerMode={developerMode}
          downloadPhase={state.phase}
          pinning={pinning}
          mutating={mutating}
          onPreview={onPreview}
          onDownload={() => void start()}
          onCancelDownload={cancel}
          onCopyPath={onCopyPath}
          onQuoteInChat={onQuoteInChat}
          onQuoteInNewChat={onQuoteInNewChat}
          onOpenSession={onOpenSession}
          onOpenVersions={onOpenVersions}
          onTogglePin={onTogglePin}
          onRename={onRename}
          onDelete={onDelete}
        />
      </div>
    </article>
  );
});
