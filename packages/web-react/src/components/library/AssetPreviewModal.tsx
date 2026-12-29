import {
  Check,
  Copy,
  Download,
  ExternalLink,
  FolderOpen,
  History,
  MessageSquareQuote,
  Pencil,
  RefreshCw,
  Trash2,
} from "lucide-react";
import { useEffect, useState } from "react";
import { apiErrorMessage, fetchTextPreview } from "../../lib/api";
import { formatBytes, openInNewTab } from "../../lib/chat/download";
import { useDeveloperMode } from "../../lib/developerMode";
import { TextPreviewHttpError } from "../../lib/projectAssetsTextPreview";
import type { ProjectAsset } from "../../lib/types";
import { useFreshSignedUrl, useSignedDownload } from "../chat/media";
import { Markdown } from "../Markdown";
import { Alert, Button, IconButton, Modal, Skeleton, Spinner, useToast } from "../ui";
import {
  extractAssetExtension,
  formatFileKindLabel,
  isAudioAsset,
  isPdfAsset,
  isVideoAsset,
  LibraryFileTile,
} from "./LibraryFileVisual";
import {
  classifyAssetCategory,
  formatAssetSourceLabel,
  isMarkdownAsset,
  isTextPreviewableAsset,
  type LibraryCategory,
  type LibraryProjectOption,
  MAX_TEXT_PREVIEW_BYTES,
  ProjectOwnershipBadge,
  resolveAssetSrc,
  useDownloadErrorToast,
  VersionCountBadge,
} from "./libraryUtils";
import { usePreviewSignedUrl } from "./usePreviewSignedUrl";

type TextPreviewState = {
  textLoading: boolean;
  textContent: string | null;
  textTruncated: boolean;
  textTotalBytes: number | null;
  textError: string | null;
};

function useTextPreviewState(params: {
  asset: ProjectAsset | null;
  canPreviewText: boolean;
  displayUrl: string | null;
  attemptKey: number;
  previewMediaFailed: boolean;
  handleMediaError: () => void;
}): TextPreviewState {
  const { asset, canPreviewText, displayUrl, attemptKey, previewMediaFailed, handleMediaError } = params;
  const [textLoading, setTextLoading] = useState(false);
  const [textContent, setTextContent] = useState<string | null>(null);
  const [textTruncated, setTextTruncated] = useState(false);
  const [textTotalBytes, setTextTotalBytes] = useState<number | null>(null);
  const [textError, setTextError] = useState<string | null>(null);

  useEffect(() => {
    setTextContent(null);
    setTextTruncated(false);
    setTextTotalBytes(null);
    setTextError(null);
    if (attemptKey < 0 || !asset || !canPreviewText || !displayUrl) {
      setTextLoading(false);
      return;
    }
    const ac = new AbortController();
    setTextLoading(true);
    void fetchTextPreview(displayUrl, { signal: ac.signal, maxBytes: MAX_TEXT_PREVIEW_BYTES })
      .then((result) => {
        if (ac.signal.aborted) return;
        setTextContent(result.text);
        setTextTruncated(result.truncated);
        setTextTotalBytes(result.totalBytes ?? asset.sizeBytes ?? null);
      })
      .catch((err) => {
        if (ac.signal.aborted) return;
        if (err instanceof TextPreviewHttpError && (err.status === 403 || err.status === 410) && !previewMediaFailed) {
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

  return { textLoading, textContent, textTruncated, textTotalBytes, textError };
}

function PreviewTextSection({
  asset,
  extLabel,
  isMd,
  textState,
  copiedContent,
  onCopyText,
}: {
  asset: ProjectAsset;
  extLabel: string;
  isMd: boolean;
  textState: TextPreviewState;
  copiedContent: boolean;
  onCopyText: () => void;
}) {
  const { textLoading, textContent, textTruncated, textTotalBytes } = textState;
  return (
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
        <div data-testid="asset-markdown-preview" className="max-h-[56vh] overflow-y-auto rounded-xl border border-border bg-surface p-4 text-body text-fg">
          <Markdown readOnly autoDetectCode={false}>
            {textContent || "（空文档）"}
          </Markdown>
        </div>
      ) : (
        <div data-testid="asset-text-preview" className="overflow-hidden rounded-xl border border-border bg-code">
          <div className="flex items-center justify-between gap-2 border-b border-border/75 px-3.5 py-2">
            <div className="flex min-w-0 items-center gap-2">
              <span className="truncate font-mono text-caption font-medium text-fg">{asset.name}</span>
              <span className="shrink-0 rounded-md bg-hover px-1.5 py-0.5 font-mono text-micro font-medium text-muted">
                {extLabel}
              </span>
            </div>
            <IconButton
              size="sm"
              shape="square"
              aria-label="复制预览内容"
              title="复制预览内容"
              onClick={onCopyText}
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
  );
}

function PreviewRichMediaBody({
  asset,
  category,
  displayUrl,
  attemptKey,
  onMediaError,
}: {
  asset: ProjectAsset;
  category: Exclude<LibraryCategory, "all">;
  displayUrl: string;
  attemptKey: number;
  onMediaError: () => void;
}) {
  if (category === "image") {
    return (
      <div className="flex max-h-[60vh] items-center justify-center overflow-hidden rounded-xl border border-border bg-bg p-2">
        <img
          key={`${asset.id}-img-${attemptKey}`}
          data-testid="asset-image-preview"
          src={displayUrl}
          alt={asset.name}
          onError={onMediaError}
          className="max-h-[56vh] max-w-full rounded-md object-contain"
        />
      </div>
    );
  }
  if (isVideoAsset(asset)) {
    return (
      <div className="overflow-hidden rounded-xl border border-border bg-black">
        <video
          key={`${asset.id}-video-${attemptKey}`}
          data-testid="asset-video-preview"
          src={displayUrl}
          controls
          playsInline
          onError={onMediaError}
          className="max-h-[60vh] w-full"
        >
          <track kind="captions" />
        </video>
      </div>
    );
  }
  if (isAudioAsset(asset)) {
    return (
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
        <audio key={`${asset.id}-audio-${attemptKey}`} data-testid="asset-audio-preview" src={displayUrl} controls onError={onMediaError} className="w-full">
          <track kind="captions" />
        </audio>
      </div>
    );
  }
  return (
    <div className="space-y-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-hover/40 px-3 py-2 sm:hidden [@media(hover:none)]:flex">
        <span className="text-caption text-muted">移动端内嵌预览若仅显示首屏或无法缩放，请在新窗口打开完整 PDF</span>
        <a
          href={displayUrl}
          target="_blank"
          rel="noopener noreferrer"
          data-testid="asset-pdf-open-new-window"
          className="inline-flex min-h-11 items-center justify-center gap-1.5 rounded-lg border border-border-strong bg-surface px-3 py-2 text-caption font-medium text-fg shadow-xs transition-colors hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <ExternalLink size={14} aria-hidden="true" />
          在新窗口打开
        </a>
      </div>
      <iframe
        key={`${asset.id}-pdf-${attemptKey}`}
        data-testid="asset-pdf-preview"
        src={displayUrl}
        title={`PDF 预览：${asset.name}`}
        className="h-[60vh] w-full rounded-xl border border-border bg-surface"
      />
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-caption text-faint">
          若当前浏览器未启用内置 PDF 阅读器，可点击「在新窗口打开」或「下载」查看完整文档。
        </p>
        <a
          href={displayUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="hidden items-center gap-1 text-caption font-medium text-muted underline-offset-2 hover:text-fg hover:underline sm:inline-flex [@media(hover:none)]:hidden"
        >
          <ExternalLink size={12} aria-hidden="true" />
          在新窗口打开
        </a>
      </div>
    </div>
  );
}

function PreviewFallbackCard({
  asset,
  category,
  textError,
  developerMode,
}: {
  asset: ProjectAsset;
  category: Exclude<LibraryCategory, "all">;
  textError: string | null;
  developerMode: boolean;
}) {
  return (
    <div className="oc-surface-recessed space-y-2 rounded-xl p-4">
      <div className="flex items-center gap-3">
        <LibraryFileTile asset={asset} category={category} size="lg" showImageThumb={false} />
        <div className="min-w-0 flex-1">
          <p className="truncate text-section font-semibold text-fg">{asset.name}</p>
          <p className="text-caption text-muted">
            {formatAssetSourceLabel(asset)}
            {asset.sizeBytes != null ? ` · ${formatBytes(asset.sizeBytes)}` : ""}
            {` · ${developerMode && asset.mime ? asset.mime : formatFileKindLabel(asset, category)}`}
          </p>
        </div>
      </div>
      {textError && (
        <p className="text-caption text-muted">在线内容预览暂不可用，可点击下方「新标签打开」或「下载」查看完整文件。</p>
      )}
      {developerMode && asset.containerPath && (
        <p className="break-all rounded-lg bg-surface px-3 py-2 font-mono text-caption text-muted">{asset.containerPath}</p>
      )}
      {asset.excerpt && <p className="whitespace-pre-wrap text-body text-fg/90">{asset.excerpt}</p>}
    </div>
  );
}

type PreviewBodyProps = {
  asset: ProjectAsset;
  category: Exclude<LibraryCategory, "all">;
  isRichMedia: boolean;
  canPreviewText: boolean;
  previewSigning: boolean;
  previewMediaFailed: boolean;
  displayUrl: string | null;
  attemptKey: number;
  onMediaError: () => void;
  onRetrySign: () => void;
  textState: TextPreviewState;
  extLabel: string;
  isMd: boolean;
  copiedContent: boolean;
  onCopyText: () => void;
  developerMode: boolean;
};

function PreviewBody(p: PreviewBodyProps) {
  if (p.previewSigning && (p.isRichMedia || p.canPreviewText)) {
    return (
      <div data-testid="asset-preview-loading" className="space-y-2 rounded-xl border border-border bg-surface p-4">
        <Skeleton className="h-4 w-2/3 rounded-md" />
        <Skeleton className="h-4 w-full rounded-md" />
        <Skeleton className="h-40 w-full rounded-xl" />
      </div>
    );
  }
  if (p.previewMediaFailed && p.isRichMedia) {
    return (
      <div data-testid="asset-preview-media-error" className="oc-surface-recessed flex flex-col items-center justify-center gap-3 rounded-xl px-4 py-8 text-center">
        <LibraryFileTile asset={p.asset} category={p.category} size="lg" showImageThumb={false} />
        <div className="space-y-1">
          <p className="text-body font-medium text-fg">预览加载失败</p>
          <p className="text-caption text-muted">文件访问链接可能已过期或网络波动，可尝试重新加载或下载查看。</p>
        </div>
        <Button variant="secondary" size="sm" onClick={p.onRetrySign} className="[@media(hover:none)]:min-h-11">
          <RefreshCw size={13} className="mr-1.5" />
          重新加载
        </Button>
      </div>
    );
  }
  if (p.isRichMedia && p.displayUrl) {
    return <PreviewRichMediaBody asset={p.asset} category={p.category} displayUrl={p.displayUrl} attemptKey={p.attemptKey} onMediaError={p.onMediaError} />;
  }
  if (p.canPreviewText && p.displayUrl && (p.textState.textLoading || p.textState.textContent !== null)) {
    return <PreviewTextSection asset={p.asset} extLabel={p.extLabel} isMd={p.isMd} textState={p.textState} copiedContent={p.copiedContent} onCopyText={p.onCopyText} />;
  }
  return <PreviewFallbackCard asset={p.asset} category={p.category} textError={p.textState.textError} developerMode={p.developerMode} />;
}

const TOUCH_BTN_CLASS = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11";

function PreviewFooterLeft({
  asset,
  mutating,
  onRename,
  onOpenVersions,
  onDelete,
}: {
  asset: ProjectAsset;
  mutating: boolean;
  onRename?: (asset: ProjectAsset) => void;
  onOpenVersions?: (asset: ProjectAsset) => void;
  onDelete?: (asset: ProjectAsset) => void;
}) {
  const hasVersions = (asset.versionCount ?? 0) > 1 && Boolean(onOpenVersions);
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {onRename && (
        <Button variant="ghost" size="sm" disabled={mutating} onClick={() => onRename(asset)} className={TOUCH_BTN_CLASS}>
          <Pencil size={14} className="mr-1.5" />
          重命名
        </Button>
      )}
      {hasVersions && (
        <Button variant="ghost" size="sm" onClick={() => onOpenVersions!(asset)} className={TOUCH_BTN_CLASS}>
          <History size={14} className="mr-1.5" />
          版本历史 ({asset.versionCount})
        </Button>
      )}
      {onDelete && (
        <Button
          variant="ghost"
          size="sm"
          disabled={mutating}
          onClick={() => onDelete(asset)}
          className={`text-danger hover:bg-danger-soft hover:text-danger ${TOUCH_BTN_CLASS}`}
        >
          <Trash2 size={14} className="mr-1.5" />
          删除
        </Button>
      )}
    </div>
  );
}

function PreviewFooterRight({
  asset,
  src,
  developerMode,
  downloading,
  isDownloadError,
  onClose,
  onCopyPath,
  onOpenSession,
  onQuoteInChat,
  onOpenNewTab,
  onDownload,
}: {
  asset: ProjectAsset;
  src: string | null;
  developerMode: boolean;
  downloading: boolean;
  isDownloadError: boolean;
  onClose: () => void;
  onCopyPath: (asset: ProjectAsset) => void;
  onOpenSession?: (sessionId: string) => void | Promise<void>;
  onQuoteInChat?: (asset: ProjectAsset) => void;
  onOpenNewTab: () => void;
  onDownload: () => void;
}) {
  return (
    <div className="flex flex-wrap items-center justify-end gap-2">
      {developerMode && (asset.containerPath || asset.url) && (
        <Button variant="ghost" size="sm" onClick={() => onCopyPath(asset)} className={TOUCH_BTN_CLASS}>
          <Copy size={14} className="mr-1.5" />
          复制路径
        </Button>
      )}
      {asset.sessionId && onOpenSession && (
        <Button
          variant="secondary"
          size="sm"
          onClick={() => {
            const sid = asset.sessionId!;
            onClose();
            void onOpenSession(sid);
          }}
          className={TOUCH_BTN_CLASS}
        >
          <FolderOpen size={14} className="mr-1.5" />
          定位原会话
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
          className={TOUCH_BTN_CLASS}
        >
          <MessageSquareQuote size={14} className="mr-1.5" />
          在对话中引用
        </Button>
      )}
      {src && (
        <Button variant="secondary" size="sm" onClick={onOpenNewTab} className={TOUCH_BTN_CLASS}>
          <ExternalLink size={14} className="mr-1.5" />
          新标签打开
        </Button>
      )}
      {src && (
        <Button variant="primary" size="sm" disabled={downloading} onClick={onDownload} className={TOUCH_BTN_CLASS}>
          {downloading ? <Spinner size={14} className="mr-1.5" /> : isDownloadError ? <RefreshCw size={14} className="mr-1.5" /> : <Download size={14} className="mr-1.5" />}
          {isDownloadError ? "重试下载" : "下载"}
        </Button>
      )}
    </div>
  );
}

function getAssetPreviewFlags(asset: ProjectAsset | null) {
  const category = asset ? classifyAssetCategory(asset) : "other";
  const isRichMedia = asset
    ? category === "image" || isVideoAsset(asset) || isAudioAsset(asset) || isPdfAsset(asset)
    : false;
  const canPreviewText = Boolean(asset && !isRichMedia && isTextPreviewableAsset(asset));
  const extLabel = asset ? (extractAssetExtension(asset.name) || category).toUpperCase() : "FILE";
  return { category, isRichMedia, canPreviewText, extLabel };
}

function useAssetPreviewModalState(asset: ProjectAsset | null) {
  const toast = useToast();
  const src = asset ? resolveAssetSrc(asset) : null;
  const signed = usePreviewSignedUrl(asset);
  const { get } = useFreshSignedUrl(src);
  const { state, start } = useSignedDownload(src, asset?.name ?? "file");
  useDownloadErrorToast(state.phase);
  const [copiedAssetId, setCopiedAssetId] = useState<string | null>(null);
  const flags = getAssetPreviewFlags(asset);
  const textState = useTextPreviewState({
    asset,
    canPreviewText: flags.canPreviewText,
    displayUrl: signed.url,
    attemptKey: signed.attemptKey,
    previewMediaFailed: signed.failed,
    handleMediaError: signed.handleMediaError,
  });

  const handleOpenNewTab = async () => {
    const resolved = (await get({ forceResign: true })) || signed.url;
    if (resolved) openInNewTab(resolved);
  };

  const handleCopyPreviewText = async () => {
    if (!textState.textContent || !asset) return;
    const targetId = asset.id;
    try {
      if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(textState.textContent);
      setCopiedAssetId(targetId);
      toast("已复制预览内容", "success");
      setTimeout(() => setCopiedAssetId((cur) => (cur === targetId ? null : cur)), 1800);
    } catch {
      toast("复制失败", "error");
    }
  };

  return {
    src,
    signed,
    downloadPhase: state.phase,
    startDownload: start,
    copiedContent: Boolean(asset && copiedAssetId === asset.id),
    flags,
    textState,
    handleOpenNewTab,
    handleCopyPreviewText,
  };
}

export function AssetPreviewModal(props: {
  asset: ProjectAsset | null;
  project?: LibraryProjectOption | null;
  mutating?: boolean;
  onClose: () => void;
  onQuoteInChat?: (asset: ProjectAsset) => void;
  onCopyPath: (asset: ProjectAsset) => void;
  onOpenSession?: (sessionId: string) => void | Promise<void>;
  onOpenVersions?: (asset: ProjectAsset) => void;
  onRename?: (asset: ProjectAsset) => void;
  onDelete?: (asset: ProjectAsset) => void;
}) {
  const { asset, project, mutating = false, onClose, onQuoteInChat, onCopyPath, onOpenSession, onOpenVersions, onRename, onDelete } = props;
  const [developerMode] = useDeveloperMode();
  const s = useAssetPreviewModalState(asset);
  const isDownloadError = Boolean(asset) && s.downloadPhase === "error";
  const showMetaHeader = Boolean(asset && (project || (asset.versionCount ?? 0) > 1));

  return (
    <Modal open={Boolean(asset)} onOpenChange={(open) => !open && onClose()} title={asset?.name ?? "文件预览"} size="lg">
      {asset && (
        <div className="space-y-4">
          {showMetaHeader && (
            <div className="flex flex-wrap items-center gap-2 text-caption text-muted">
              {project && (
                <>
                  <span>所属项目</span>
                  <ProjectOwnershipBadge project={project} />
                </>
              )}
              <VersionCountBadge versionCount={asset.versionCount} assetName={asset.name} onClick={onOpenVersions ? () => onOpenVersions(asset) : undefined} />
            </div>
          )}

          <PreviewBody
            asset={asset}
            category={s.flags.category}
            isRichMedia={s.flags.isRichMedia}
            canPreviewText={s.flags.canPreviewText}
            previewSigning={s.signed.loading}
            previewMediaFailed={s.signed.failed}
            displayUrl={s.signed.url}
            attemptKey={s.signed.attemptKey}
            onMediaError={s.signed.handleMediaError}
            onRetrySign={s.signed.retry}
            textState={s.textState}
            extLabel={s.flags.extLabel}
            isMd={isMarkdownAsset(asset)}
            copiedContent={s.copiedContent}
            onCopyText={() => void s.handleCopyPreviewText()}
            developerMode={developerMode}
          />

          {isDownloadError && (
            <Alert tone="danger">
              <div data-testid="asset-preview-download-error" className="flex flex-wrap items-center justify-between gap-2">
                <span>下载失败，请检查网络或稍后重试。</span>
                <Button variant="secondary" size="sm" onClick={() => void s.startDownload()} className="[@media(hover:none)]:min-h-11">
                  <RefreshCw size={13} className="mr-1.5" />
                  重试下载
                </Button>
              </div>
            </Alert>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-3">
            <PreviewFooterLeft asset={asset} mutating={mutating} onRename={onRename} onOpenVersions={onOpenVersions} onDelete={onDelete} />
            <PreviewFooterRight
              asset={asset}
              src={s.src}
              developerMode={developerMode}
              downloading={s.downloadPhase === "downloading"}
              isDownloadError={isDownloadError}
              onClose={onClose}
              onCopyPath={onCopyPath}
              onOpenSession={onOpenSession}
              onQuoteInChat={onQuoteInChat}
              onOpenNewTab={() => void s.handleOpenNewTab()}
              onDownload={() => void s.startDownload()}
            />
          </div>
        </div>
      )}
    </Modal>
  );
}
