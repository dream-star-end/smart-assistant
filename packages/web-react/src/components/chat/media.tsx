import { domainViews } from "../../hooks/domainViews";
import { useState } from "react";
import { useFreshSignedUrl, useMediaAuthKey, useSignedDownload, useSignedSrc } from "../../hooks/useSignedMedia";
export { MediaSignProvider, useMediaSigner, useFreshSignedUrl, useSignedDownload, useSignedSrc } from "../../hooks/useSignedMedia";
import { AlertCircle, Download, FileArchive, FileSpreadsheet, FileText, PanelRightOpen, Pencil, RotateCcw, X } from "lucide-react";
import type { MediaRef } from "../../lib/chat/frames";
import { classifyMediaRef, needsSignedSrc, type ResolvedMedia } from "../../lib/chat/media";
import { PRODUCT_CAPABILITIES } from "../../lib/productCapabilities";
import { dispatchOpenInWorkbench } from "../../lib/workbenchOpen";
import { useImageEditActions } from "../../hooks/useImageEditActions";
import { downloadPercent, formatBytes } from "../../lib/chat/download";
import { cn } from "../../lib/utils";
import { authScopedImageIdentity, findReusableCachedImage, pickThumbnailWidth } from "../../lib/chat/imageBytes";
import { useProgressiveImage } from "../../lib/chat/useProgressiveImage";
import { LazyBoundary } from "../ChunkErrorBoundary";
import { createRetryableLazy } from "../ui/retryableLazy";
import { useTimelineEagerMedia } from "../../lib/chat/timelineEager";

// 首屏瘦身(2026-09-17 first-screen-budget 471.4KB > 460KB):全屏查看器及其三模式
// (ImageAnnotationEditor 圈选编辑 / ImageCommentMode / ImageResizeMode,合计 ≈11.5KB gzip)
// 只在用户点开大图时才需要,改 createRetryableLazy 移出入口静态闭包并在 chunk 404 时可重试恢复。
const ImageViewer = createRetryableLazy(() =>
  domainViews().imageViewer().then((m) => ({ default: m.ImageViewer })),
);

// 首屏瘦身(OCV5-765):活跃 <video> 播放层及其 ArkWeb 防遮挡 observer 只在点击播放时挂载，
// 改 createRetryableLazy 移出入口静态闭包，chunk 加载失败后重试自动重建。
const InlineVideoActive = createRetryableLazy(() => import("../../lib/chat/InlineVideoActive"));

/** 气泡缩略默认按 dpr 选档:标屏 640,retina 1280(与服务端白名单一致)。 */
function defaultThumbWidth(): 640 | 1280 {
  const dpr = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;
  return pickThumbnailWidth(640, dpr);
}

/**
 * 可放大图片(共享灯箱 + 编辑入口):点击开全屏查看器(2026-07-07 boss 反馈"agent 响应的
 * 图表不支持放大")。覆盖 assistant 响应里图片的两条渲染路径 —— markdown 行内 <img>
 * (SignedImg)与媒体附件卡(MediaItem image)。左下角常驻「编辑」胶囊(需求 §3):点击=
 * **直接开全屏查看器并进入圈选编辑器**(不是先进查看器再点),桌面 hover 现、移动端常显;
 * 仅在当前可编辑(image2 门控:ImageEditActionsContext.submitImageEdit 存在)时出现,不再
 * 与右下角浮钮双入口并存。加载中亮深色 shimmer 骨架(禁纯白/白闪,需求 §2)。
 * Composer 的附件灯箱是上传预览语义,独立保留。
 */
export function ZoomableImage({
  src,
  alt,
  title,
  imgClassName,
  onError,
  signPath,
  thumbWidth,
  readOnly = false,
  referrerPolicy,
  loading,
}: {
  src: string | null;
  alt: string;
  /** Markdown 图片可选标题；从原生 img 路径迁移时必须保留。 */
  title?: string;
  /** 缩略态 <img> 的样式(灯箱内恒全尺寸 object-contain)。 */
  imgClassName?: string;
  onError?: React.ReactEventHandler<HTMLImageElement>;
  /** 原始容器路径(src 是签名 URL 时传)。传了才有"开灯箱/开原图时点击时重签"能力,也作字节缓存身份。 */
  signPath?: string | null;
  /** 缩略请求宽度(640/1280);缺省按 dpr 自选。null = 直接取原图(不缩)。 */
  thumbWidth?: number | null;
  /** 站内信等只读上下文：保留灯箱/下载，不暴露聊天图片编辑入口。 */
  readOnly?: boolean;
  /** 外链只读图片必须贯穿缩略态与查看器，避免向第三方泄漏站内信页面地址。 */
  referrerPolicy?: React.HTMLAttributeReferrerPolicy;
  /** 仅缩略态使用；外链站内信图片保留原生 lazy loading。 */
  loading?: React.ImgHTMLAttributes<HTMLImageElement>["loading"];
}) {
  const [open, setOpen] = useState(false);
  // 查看器懒块的挂载闸:首次打开前不挂载(不下载 chunk);打开过一次后常驻,保持与原先
  // 「始终挂载、按 open 显隐」一致的状态保留语义(Radix Dialog 关闭态本就不渲染内容)。
  const [viewerMounted, setViewerMounted] = useState(false);
  // 「当前可编辑图片」的唯一判定 = ImageEditActionsContext.submitImageEdit 是否注入
  // (image2 开放 + GPT 引擎模型)。收敛到单一权威,不再各自平行判定。
  const canEdit = !readOnly && !!useImageEditActions().submitImageEdit;
  const { get, peek, cacheIdentity } = useFreshSignedUrl(signPath ?? null);

  // 缩略分级 + 流式进度 + 字节复用(单一 hook 收口)。签名 URL 请求 ?w=<640|1280>;
  // 直链/本地 blob 零网络透传。懒加载:进视口才拉,避免长会话多图打爆 per-uid 6 并发闸;
  // 已命中共享字节缓存时直接首帧出图,不受懒加载和旧签名 TTL 阻塞。
  const eagerMedia = useTimelineEagerMedia();
  const width = thumbWidth === undefined ? defaultThumbWidth() : thumbWidth;
  const { containerRef, objectUrl, percent, status, reload, onImageError } = useProgressiveImage({
    src,
    width,
    cacheIdentity,
    resolveSrc: get,
    lazy: !eagerMedia,
    allowCachedWithoutSrc: Boolean(signPath),
  });

  // 灯箱内用的最新签名 URL:开灯箱那一刻刷新(挂载 >5min 后再看大图,旧 URL 已死)。
  const [freshSrc, setFreshSrc] = useState<string | null>(null);
  const display = freshSrc ?? src ?? "";
  const signFresh = () => {
    if (signPath) void get().then((u) => u && setFreshSrc(u));
  };
  // 缩略图与左下角「编辑」胶囊都开**查看器 view 模式**(image r4 §5a):进去先看大图,
  // 再从底部动作条三选 编辑/评论/调整大小。编辑可用性由查看器内动作条据 ImageEditActionsContext
  // 门控(单一权威),此处不再各自判定。
  const openViewer = () => {
    setViewerMounted(true);
    setOpen(true);
    signFresh();
  };
  const handleOpenChange = (o: boolean) => {
    setOpen(o);
    if (o) {
      setViewerMounted(true);
      signFresh();
    }
  };
  return (
    <>
      <span ref={containerRef} className="group relative inline-block max-w-full">
        <button
          type="button"
          // 失败态复用同一钮做「点击重试」(避免 button 内嵌 button 的非法 DOM);
          // 就绪/加载态点击开查看器。
          aria-label={
            status === "error"
              ? `继续加载${alt ? ` ${alt}` : "图片"}`
              : `放大查看${alt ? ` ${alt}` : "图片"}`
          }
          onClick={() => (status === "error" ? reload() : openViewer())}
          className="relative block max-w-full cursor-zoom-in overflow-hidden rounded-lg outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-bg"
        >
          {objectUrl && (
            <img
              src={objectUrl}
              alt={alt}
              title={title}
              decoding="async"
              referrerPolicy={referrerPolicy}
              loading={loading}
              onError={(e) => {
                const handled = onImageError();
                if (!handled) onError?.(e);
              }}
              className={cn(imgClassName, status !== "loaded" && "absolute inset-0 h-full w-full opacity-0")}
            />
          )}
          {/* 加载中/未就绪:深色 shimmer 骨架 + 居中百分比(禁纯白;reduced-motion 由 CSS 处理)。
              失败:同骨架底 +「加载失败 · 点击继续」文案。加载完由 <img> 接管尺寸。 */}
          {status !== "loaded" && (
            <span
              className="oc-img-skeleton flex h-40 w-64 max-w-full items-center justify-center rounded-lg"
              {...(status === "error" ? { role: "alert" } : { "aria-hidden": true })}
            >
              <span className="flex items-center gap-1 text-center text-xs font-medium tabular-nums text-white/85 drop-shadow">
                {status === "error" ? (
                  <>
                    <RotateCcw size={12} /> 加载失败 · 点击继续
                  </>
                ) : percent != null ? (
                  `${percent}%`
                ) : (
                  "加载中…"
                )}
              </span>
            </span>
          )}
        </button>
        {canEdit && (
          <button
            type="button"
            data-product-feature={PRODUCT_CAPABILITIES.images.id}
            aria-label="编辑图片"
            title="编辑 · Image 2"
            onClick={() => openViewer()}
            // 桌面**常显**(此前 sm:opacity-0 仅 hover 才现 → 鼠标用户发现不了编辑入口,是
            // 「电脑端用不了」的主因之一);移动端本就常显。hover 只做底色加深的强调,不再靠它
            // 决定"有没有入口"。cursor-pointer 显式声明(不依赖全局兜底,这是关键交互点)。
            className="absolute bottom-2 left-2 flex min-h-11 cursor-pointer items-center gap-1.5 rounded-full bg-black/65 px-3 text-xs font-medium text-white shadow-float backdrop-blur transition-colors hover:bg-black/85 sm:min-h-9"
          >
            <Pencil size={15} />编辑
          </button>
        )}
      </span>
      {/* 全屏沉浸查看器(替代旧内联灯箱):三模式 编辑/评论/调整大小。签名不在此复制,
          下传 get/peek(点击时签名权威);submit 由 App 经 ImageEditActionsContext 供给。
          display=开灯箱时现签的最新 URL;initialMode 恒 'view'(胶囊改开 view 模式,§5a)。
          查看器是懒块:首次点开才挂载(LazyBoundary = chunk 拉取期空 fallback + 发版后旧标签页
          拉不到旧 chunk 时的「刷新」兜底),之后常驻。 */}
      {viewerMounted && (
        <LazyBoundary fallback={null}>
          <ImageViewer
            open={open}
            onOpenChange={handleOpenChange}
            src={display}
            alt={alt}
            signPath={signPath ?? null}
            cacheIdentity={cacheIdentity}
            get={get}
            peek={peek}
            initialMode="view"
            readOnly={readOnly}
            referrerPolicy={referrerPolicy}
          />
        </LazyBoundary>
      )}
    </>
  );
}

/** markdown 行内 <img>：容器路径主动签名后渲染，否则直渲。已命中字节缓存时免签直出。 */
export function SignedImg(
  props: React.ImgHTMLAttributes<HTMLImageElement> & { readOnly?: boolean },
) {
  const { src, alt, readOnly, ...rest } = props;
  const rawSrc = typeof src === "string" ? src : null;
  const signPath = rawSrc && needsSignedSrc(rawSrc) ? rawSrc : null;
  const authKey = useMediaAuthKey();
  const thumbWidth = defaultThumbWidth();
  const hasCached = Boolean(
    signPath && findReusableCachedImage(authScopedImageIdentity(authKey, signPath), thumbWidth),
  );
  const { url: resolved, onError } = useSignedSrc(hasCached ? null : rawSrc);
  if (!resolved && !hasCached) {
    return (
      <span className="inline-flex items-center gap-1 rounded-md bg-hover px-2 py-1 text-xs text-faint">
        <FileText size={12} /> {alt || "媒体加载中…"}
      </span>
    );
  }
  return (
    <ZoomableImage
      src={resolved}
      alt={typeof alt === "string" ? alt : ""}
      onError={onError}
      signPath={signPath}
      thumbWidth={thumbWidth}
      imgClassName={typeof rest.className === "string" ? rest.className : undefined}
      readOnly={readOnly}
    />
  );
}

function InlineVideoPlayer(
  props: React.VideoHTMLAttributes<HTMLVideoElement> & { src?: string; filename?: string },
) {
  const { src, filename, ...videoProps } = props;
  const rawSrc = typeof src === "string" ? src.trim() : "";
  const displayName = (filename || rawSrc.split("/").pop()?.split("?")[0] || "视频").trim();
  const authKey = useMediaAuthKey();
  const { get } = useFreshSignedUrl(rawSrc || null);
  const sourceKey = `${rawSrc}\0${String(authKey ?? "")}`;
  const [engaged, setEngaged] = useState<{ key: string; action: "play" | "download" } | null>(null);
  const activeAction = engaged?.key === sourceKey ? engaged.action : null;

  if (!rawSrc) {
    return (
      <span className="inline-flex items-center gap-1 rounded-md bg-hover px-2 py-1 text-xs text-faint">
        <FileText size={12} /> 视频地址无效
      </span>
    );
  }

  const coverCard = (
    <div className="my-2 flex w-full max-w-md items-center gap-2 rounded-lg border border-border bg-surface p-2">
      <button
        type="button"
        onClick={() => setEngaged({ key: sourceKey, action: "play" })}
        aria-label={`播放视频 ${displayName}`}
        className="flex min-h-[44px] min-w-0 flex-1 items-center gap-3 rounded-md px-2 py-1.5 text-left transition-colors hover:bg-hover"
      >
        <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-accent-soft text-accent">
          <svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true" className="size-4 translate-x-[1px]">
            <path d="M4.5 3.2a.8.8 0 0 1 1.22-.68l7.2 4.8a.8.8 0 0 1 0 1.36l-7.2 4.8A.8.8 0 0 1 4.5 12.8V3.2Z" />
          </svg>
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-medium text-fg">播放视频</span>
          <span className="block truncate text-xs text-muted">{displayName} · 页内播放</span>
        </span>
      </button>
      <button
        type="button"
        aria-label={`下载 ${displayName}`}
        onClick={() => setEngaged({ key: sourceKey, action: "download" })}
        className="inline-flex min-h-[36px] shrink-0 items-center gap-1 rounded-md px-2.5 text-xs font-medium text-muted hover:bg-hover hover:text-fg"
      >
        <Download size={13} />
        下载
      </button>
    </div>
  );

  if (activeAction) {
    return (
      <LazyBoundary fallback={coverCard}>
        <InlineVideoActive
          key={sourceKey}
          rawSrc={rawSrc}
          displayName={displayName}
          initialAction={activeAction}
          get={get}
          videoProps={videoProps}
        />
      </LazyBoundary>
    );
  }

  return coverCard;
}

/**
 * markdown 行内 <video>：点击后才签名并挂载单个页内 <video>，避免鸿蒙 ArkWeb 空闲预加载/同层遮挡侧栏。
 * playsInline 放在 rest 之后，并剥离 autoPlay，确保只在用户点击时页内起播。
 */
export function SignedVideo(props: React.VideoHTMLAttributes<HTMLVideoElement> & { src?: string }) {
  return <InlineVideoPlayer {...props} />;
}

/** markdown 行内 <audio>：容器路径签名后渲染。 */
export function SignedAudio(props: React.AudioHTMLAttributes<HTMLAudioElement> & { src?: string }) {
  const { src, ...rest } = props;
  const { url: resolved, onError } = useSignedSrc(typeof src === "string" ? src : null);
  if (!resolved) {
    return (
      <span className="inline-flex items-center gap-1 rounded-md bg-hover px-2 py-1 text-xs text-faint">
        <FileText size={12} /> 音频加载中…
      </span>
    );
  }
  return <AudioPlayer src={resolved} onError={onError} className="my-2 w-full max-w-sm" {...rest} />;
}

function AudioPlayer(props: React.AudioHTMLAttributes<HTMLAudioElement>) {
  return <audio controls {...props} />;
}

/** Never expose an expiring bearer URL in the DOM. Resolve it for each user gesture instead. */
function downloadLinkProps(download: () => Promise<void>) {
  const begin = (event: React.MouseEvent<HTMLAnchorElement>) => {
    event.preventDefault();
    void download();
  };
  return { href: "#", rel: "noreferrer", onClick: begin, onContextMenu: begin, onAuxClick: begin };
}

type FileVisual = {
  Icon: typeof FileText;
  iconColor: string;
  badgeClass: string;
  extLabel: string | null;
};

const DOC_EXT = new Set(["doc", "docx", "rtf", "odt"]);
const SHEET_EXT = new Set(["xls", "xlsx", "csv", "tsv", "ods"]);
const ARCHIVE_EXT = new Set(["zip", "tar", "gz", "tgz", "rar", "7z", "bz2", "xz"]);
const SLIDE_EXT = new Set(["ppt", "pptx", "key", "odp"]);

function getFileVisual(name: string): FileVisual {
  const clean = name.split("?")[0] ?? name;
  const ext = /^.+?\.([a-z0-9]{1,8})$/i.exec(clean)?.[1]?.toLowerCase() ?? "";
  if (ext === "pdf") {
    return { Icon: FileText, iconColor: "text-danger", badgeClass: "bg-danger-soft text-danger", extLabel: "PDF" };
  }
  if (DOC_EXT.has(ext)) {
    return { Icon: FileText, iconColor: "text-accent", badgeClass: "bg-accent-soft text-accent", extLabel: ext.toUpperCase() };
  }
  if (SHEET_EXT.has(ext)) {
    return { Icon: FileSpreadsheet, iconColor: "text-success", badgeClass: "bg-success-soft text-success", extLabel: ext.toUpperCase() };
  }
  if (ARCHIVE_EXT.has(ext)) {
    return { Icon: FileArchive, iconColor: "text-warning", badgeClass: "bg-warning-soft text-warning", extLabel: ext.toUpperCase() };
  }
  if (SLIDE_EXT.has(ext)) {
    return { Icon: FileText, iconColor: "text-warning", badgeClass: "bg-warning-soft text-warning", extLabel: ext.toUpperCase() };
  }
  return {
    Icon: FileText,
    iconColor: "text-muted",
    badgeClass: "bg-hover text-muted",
    extLabel: ext && ext.length <= 6 ? ext.toUpperCase() : null,
  };
}

/** markdown 行内/正文里的容器文件路径 → 可下载文件胶囊或紧凑交付条。非媒体文件(txt/docx/pdf/zip…)。
 * 经 /api/media-sign 把容器路径换成同源签名 URL；小文件原生 <a download>，大文件 fetch 流式带进度。 */
export function SignedFileCard({
  src,
  filename,
  label,
  variant = "card",
  fallbackCode,
}: {
  src?: string;
  filename?: string;
  label?: React.ReactNode;
  /** "inline"：24px 行内轻胶囊（嵌在正文句中零行高撕裂）；"card"：38px 独行紧凑交付条（默认）。 */
  variant?: "inline" | "card";
  /** 仅行内反引号路径传入：签名确认不可达（settled && !resolved）时回退普通行内 <code>。 */
  fallbackCode?: string;
}) {
  // resolved 只做占位门(容器冷启签不出→不可点)与锚点 href 装饰;真正的下载 URL 由
  // useSignedDownload 在**点击时**解析(挂载时 URL 5min 即过期,冻结它=410 死循环)。
  const { url: resolved, settled } = useSignedSrc(typeof src === "string" ? src : null);
  const name = (filename || (typeof src === "string" ? src.split("/").pop() : "") || "文件").trim();
  const { state, start, cancel, direct } = useSignedDownload(typeof src === "string" ? src : null, name);
  const ft = getFileVisual(name);
  const FileIcon = ft.Icon;
  const titleText = typeof label === "string" ? label : name;
  const isInline = variant === "inline";
  const canOpenInWorkbench = typeof src === "string" && src.startsWith("/");

  const openWorkbench = () => {
    if (!canOpenInWorkbench) return;
    dispatchOpenInWorkbench({
      path: src,
      title: name,
      tab: "outputs",
    });
  };

  // 未签名：行内路径若签名已结算仍不可达（远端/无权限/不存在），退回普通行内 <code> 避免死卡。
  if (!resolved) {
    if (isInline && settled) {
      return <code>{fallbackCode || titleText}</code>;
    }
    if (isInline) {
      return (
        <span
          data-filecard-variant="inline"
          className="mx-0.5 inline-flex h-6 min-w-0 max-w-full items-center gap-1.5 rounded-sm border border-border bg-surface/80 px-1.5 align-[-0.18em] text-meta leading-none text-muted"
          title="文件准备中…(容器冷启时稍候)"
        >
          <FileIcon size={13} aria-hidden className={cn("shrink-0 opacity-70", ft.iconColor)} />
          <span className="min-w-0 max-w-[18rem] truncate font-medium" title={titleText}>
            {label ?? name}
          </span>
          <Download size={11.5} aria-hidden className="shrink-0 text-faint opacity-70" />
        </span>
      );
    }
    return (
      <span
        data-filecard-variant="card"
        className="my-1 inline-flex min-h-[38px] min-w-0 max-w-full items-center gap-2 rounded-lg border border-border bg-surface px-2.5 py-1.5"
        title="文件准备中…(容器冷启时稍候)"
      >
        <span className={cn("flex size-6 shrink-0 items-center justify-center rounded-sm opacity-75", ft.badgeClass)}>
          <FileIcon size={14} aria-hidden />
        </span>
        <span className="min-w-0 flex-1 truncate text-body font-medium text-muted" title={titleText}>
          {label ?? name}
        </span>
        {ft.extLabel && (
          <span aria-hidden className="hidden shrink-0 font-mono text-caption text-faint sm:inline">
            {ft.extLabel}
          </span>
        )}
        <Download size={14} aria-hidden className="shrink-0 text-faint" />
      </span>
    );
  }

  // 下载中：行内态保持 24px 高度 + 胶囊底边 2px 进度线；独行态单行内联进度条 + 百分比 + 取消。
  if (state.phase === "downloading") {
    const pct = downloadPercent(state.loaded, state.total);
    if (isInline) {
      return (
        <span
          data-filecard-variant="inline"
          className="relative mx-0.5 inline-flex h-6 min-w-0 max-w-full items-center overflow-hidden rounded-sm border border-accent/40 bg-surface align-[-0.18em] text-meta leading-none shadow-2xs"
        >
          <span className="inline-flex min-w-0 items-center gap-1.5 px-1.5 text-fg">
            <FileIcon size={13} aria-hidden className={cn("shrink-0", ft.iconColor)} />
            <span className="min-w-0 max-w-[14rem] truncate font-medium" title={titleText}>
              {label ?? name}
            </span>
            <span className="shrink-0 font-mono text-caption font-semibold tabular-nums text-accent">
              {pct != null ? `${pct}%` : formatBytes(state.loaded)}
            </span>
          </span>
          <span aria-hidden className="h-3 w-px shrink-0 bg-border" />
          <button
            type="button"
            onClick={cancel}
            aria-label="取消下载"
            className="inline-flex h-full w-6 shrink-0 items-center justify-center text-faint transition-colors hover:bg-hover hover:text-danger"
          >
            <X size={12} aria-hidden />
          </button>
          <span
            className="pointer-events-none absolute inset-x-0 bottom-0 h-[2px] bg-hover"
            role="progressbar"
            aria-label={`下载 ${name}`}
            tabIndex={0}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={pct ?? undefined}
          >
            <span
              className={cn(
                "block h-full bg-accent transition-[width] duration-150",
                pct == null && "oc-indeterminate-bar w-1/3",
              )}
              style={pct != null ? { width: `${pct}%` } : undefined}
            />
          </span>
        </span>
      );
    }
    return (
      <span
        data-filecard-variant="card"
        className="my-1 inline-flex min-h-[38px] w-full min-w-0 max-w-[min(380px,100%)] items-center gap-2 rounded-lg border border-accent/35 bg-surface px-2.5 py-1.5 shadow-2xs"
      >
        <span className={cn("flex size-6 shrink-0 items-center justify-center rounded-sm", ft.badgeClass)}>
          <FileIcon size={14} aria-hidden />
        </span>
        <span className="min-w-0 max-w-[10rem] truncate text-body font-medium text-fg" title={titleText}>
          {label ?? name}
        </span>
        <span className="flex min-w-0 flex-1 items-center gap-2">
          <span
            className="h-1 flex-1 overflow-hidden rounded-full bg-hover"
            role="progressbar"
            aria-label={`下载 ${name}`}
            tabIndex={0}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={pct ?? undefined}
          >
            {/* total 未知时不确定态(1/3 宽脉冲)；已知则按百分比推进 */}
            <span
              className={cn(
                "block h-full rounded-full bg-accent transition-[width] duration-150",
                pct == null && "oc-indeterminate-bar w-1/3",
              )}
              style={pct != null ? { width: `${pct}%` } : undefined}
            />
          </span>
          <span className="shrink-0 font-mono text-caption font-medium tabular-nums text-accent">
            {pct != null ? `${pct}%` : formatBytes(state.loaded)}
          </span>
        </span>
        <button
          type="button"
          onClick={cancel}
          aria-label="取消下载"
          className="inline-flex size-6 shrink-0 items-center justify-center rounded-md text-faint transition-colors hover:bg-hover hover:text-danger [@media(hover:none)]:size-8"
        >
          <X size={13} aria-hidden />
        </button>
      </span>
    );
  }

  // 失败：下载失败 + 重试 + 直接下载（原生兜底：iOS blob 异常等不可检测场景的逃生门）。
  if (state.phase === "error") {
    if (isInline) {
      return (
        <span
          data-filecard-variant="inline"
          className="mx-0.5 inline-flex h-6 min-w-0 max-w-full items-center overflow-hidden rounded-sm border border-danger/35 bg-danger-soft align-[-0.18em] text-meta leading-none"
        >
          <span className="inline-flex min-w-0 items-center gap-1 px-1.5 text-danger">
            <AlertCircle size={12.5} aria-hidden className="shrink-0" />
            <span className="min-w-0 max-w-[11rem] truncate font-medium" title={titleText}>
              {label ?? name}
            </span>
            <span className="shrink-0 text-caption">下载失败</span>
          </span>
          <span aria-hidden className="h-3 w-px shrink-0 bg-danger/25" />
          <button
            type="button"
            onClick={() => void start()}
            className="inline-flex h-full shrink-0 items-center gap-1 px-1.5 text-caption font-medium text-accent transition-colors hover:bg-surface/60"
          >
            <RotateCcw size={11} aria-hidden /> 继续
          </button>
          <span aria-hidden className="h-3 w-px shrink-0 bg-danger/25" />
          <a
            data-filecard-link="true"
            {...downloadLinkProps(direct)}
            className="inline-flex h-full shrink-0 items-center px-1.5 text-caption font-medium text-muted no-underline transition-colors hover:bg-surface/60 hover:text-fg"
          >
            直接下载
          </a>
        </span>
      );
    }
    return (
      <span
        data-filecard-variant="card"
        className="my-1 inline-flex min-h-[38px] min-w-0 max-w-full flex-wrap items-center gap-x-2.5 gap-y-1 rounded-lg border border-danger/30 bg-danger-soft px-2.5 py-1.5"
      >
        <span className="inline-flex min-w-0 items-center gap-2">
          <span className="flex size-6 shrink-0 items-center justify-center rounded-sm bg-danger/15 text-danger">
            <AlertCircle size={14} aria-hidden />
          </span>
          <span className="min-w-0 max-w-[14rem] truncate text-body font-medium text-fg" title={titleText}>
            {label ?? name}
          </span>
          <span className="shrink-0 text-caption font-medium text-danger">下载失败</span>
        </span>
        <span className="inline-flex items-center gap-2.5 text-caption">
          <button
            type="button"
            onClick={() => void start()}
            className="inline-flex h-6 items-center gap-1 font-medium text-accent hover:underline"
          >
            <RotateCcw size={12} aria-hidden /> 继续
          </button>
          <a
            data-filecard-link="true"
            {...downloadLinkProps(direct)}
            className="inline-flex h-6 items-center font-medium text-muted no-underline hover:text-fg hover:underline"
          >
            直接下载
          </a>
        </span>
      </span>
    );
  }

  // idle：href 不暴露挂载态 signed URL（右键/长按另存会拿到 5min 后的 410 JSON）。
  // 左键/右键/辅助键一律走 start()（点击时重签）；容器路径同步提供「工作台预览」图标入口直达右侧 Workbench。
  if (isInline) {
    if (!canOpenInWorkbench) {
      return (
        <a
          data-filecard-variant="inline"
          data-filecard-link="true"
          data-product-feature={PRODUCT_CAPABILITIES.artifacts.id}
          {...downloadLinkProps(start)}
          className="group/fc mx-0.5 inline-flex h-6 min-w-0 max-w-full items-center gap-1.5 rounded-sm border border-border-strong/75 bg-surface px-1.5 align-[-0.18em] text-meta leading-none text-fg no-underline shadow-2xs transition-colors hover:border-accent/45 hover:bg-hover [@media(hover:none)]:h-8"
        >
          <FileIcon size={13} aria-hidden className={cn("shrink-0", ft.iconColor)} />
          <span className="min-w-0 max-w-[18rem] truncate font-medium" title={titleText}>
            {label ?? name}
          </span>
          <Download size={11.5} aria-hidden className="shrink-0 text-faint transition-colors group-hover/fc:text-accent" />
        </a>
      );
    }
    return (
      <span
        data-filecard-variant="inline"
        className="group/fc mx-0.5 inline-flex h-6 min-w-0 max-w-full items-center overflow-hidden rounded-sm border border-border-strong/75 bg-surface align-[-0.18em] text-meta leading-none shadow-2xs transition-colors hover:border-accent/45 [@media(hover:none)]:h-8"
      >
        <a
          data-filecard-link="true"
          data-product-feature={PRODUCT_CAPABILITIES.artifacts.id}
          {...downloadLinkProps(start)}
          className="inline-flex h-full min-w-0 items-center gap-1.5 px-1.5 text-fg no-underline transition-colors hover:bg-hover"
        >
          <FileIcon size={13} aria-hidden className={cn("shrink-0", ft.iconColor)} />
          <span className="min-w-0 max-w-[18rem] truncate font-medium" title={titleText}>
            {label ?? name}
          </span>
          <Download size={11.5} aria-hidden className="shrink-0 text-faint transition-colors group-hover/fc:text-accent" />
        </a>
        <span aria-hidden className="h-3 w-px shrink-0 bg-border" />
        <button
          type="button"
          data-testid="signed-file-workbench-preview"
          aria-label={`在右侧工作台预览 ${name}`}
          title="在右侧工作台预览"
          onClick={openWorkbench}
          className="inline-flex h-full w-6 shrink-0 items-center justify-center text-faint outline-none transition-colors hover:bg-accent-soft hover:text-accent focus-visible:ring-1 focus-visible:ring-ring group-hover/fc:text-muted [@media(hover:none)]:w-8"
        >
          <PanelRightOpen size={12} aria-hidden />
        </button>
      </span>
    );
  }

  if (!canOpenInWorkbench) {
    return (
      <a
        data-filecard-variant="card"
        data-filecard-link="true"
        data-product-feature={PRODUCT_CAPABILITIES.artifacts.id}
        {...downloadLinkProps(start)}
        className="group/fc my-1 inline-flex min-h-[38px] min-w-0 max-w-full items-center gap-2 rounded-lg border border-border bg-surface px-2.5 py-1.5 text-fg no-underline shadow-2xs transition-colors hover:border-border-strong hover:bg-hover [@media(hover:none)]:min-h-11"
      >
        <span className={cn("flex size-6 shrink-0 items-center justify-center rounded-sm", ft.badgeClass)}>
          <FileIcon size={14} aria-hidden />
        </span>
        <span className="min-w-0 flex-1 truncate text-body font-medium text-fg" title={titleText}>
          {label ?? name}
        </span>
        {ft.extLabel && (
          <span aria-hidden className="hidden shrink-0 font-mono text-caption text-faint sm:inline">
            {ft.extLabel}
          </span>
        )}
        <Download size={14} aria-hidden className="shrink-0 text-faint transition-colors group-hover/fc:text-accent" />
      </a>
    );
  }
  return (
    <span
      data-filecard-variant="card"
      className="group/fc my-1 inline-flex min-h-[38px] min-w-0 max-w-full items-center gap-1 overflow-hidden rounded-lg border border-border bg-surface pr-1.5 shadow-2xs transition-colors hover:border-border-strong [@media(hover:none)]:min-h-11"
    >
      <a
        data-filecard-link="true"
        data-product-feature={PRODUCT_CAPABILITIES.artifacts.id}
        {...downloadLinkProps(start)}
        className="inline-flex min-w-0 flex-1 items-center gap-2 px-2.5 py-1.5 text-fg no-underline transition-colors hover:bg-hover [@media(hover:none)]:min-h-11"
      >
        <span className={cn("flex size-6 shrink-0 items-center justify-center rounded-sm", ft.badgeClass)}>
          <FileIcon size={14} aria-hidden />
        </span>
        <span className="min-w-0 flex-1 truncate text-body font-medium text-fg" title={titleText}>
          {label ?? name}
        </span>
        {ft.extLabel && (
          <span aria-hidden className="hidden shrink-0 font-mono text-caption text-faint sm:inline">
            {ft.extLabel}
          </span>
        )}
        <Download size={14} aria-hidden className="shrink-0 text-faint transition-colors group-hover/fc:text-accent" />
      </a>
      <button
        type="button"
        data-testid="signed-file-workbench-preview"
        aria-label={`在右侧工作台预览 ${name}`}
        title="在右侧工作台预览"
        onClick={openWorkbench}
        className="inline-flex size-7 shrink-0 items-center justify-center rounded-md text-faint outline-none transition-colors hover:bg-accent-soft hover:text-accent focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:size-9"
      >
        <PanelRightOpen size={14} aria-hidden />
      </button>
    </span>
  );
}

/** 单个已分类媒体的实际元素（image/video/audio/file）。 */
function MediaItem({ item }: { item: ResolvedMedia }) {
  const path = item.mode === "sign" && item.kind !== "video" ? item.path : null;
  const direct = item.mode === "direct" ? item.src : null;
  const authKey = useMediaAuthKey();
  const thumbWidth = defaultThumbWidth();
  const hasCachedImage = Boolean(
    item.kind === "image" &&
      path &&
      findReusableCachedImage(authScopedImageIdentity(authKey, path), thumbWidth),
  );
  const { url: signed, onError } = useSignedSrc(hasCachedImage ? null : path);
  const url = direct ?? signed;

  if (item.mode === "none") {
    // 不可下载(无 URL 也无可签路径):纯展示,用 span 而非无 href 的 <a>(a11y:假链接)。
    return (
      <span
        className="flex min-h-[38px] min-w-0 max-w-full items-center gap-2 rounded-lg border border-border bg-surface px-2.5 py-1.5 text-body text-muted"
        title={item.filename || "附件"}
      >
        <FileText size={14} aria-hidden className="shrink-0" />
        <span className="min-w-0 flex-1 truncate">{item.filename || "附件"}</span>
      </span>
    );
  }
  if (item.mode === "sign" && item.kind === "file") {
    // 容器内非媒体文件:收口到 SignedFileCard(点击时签名 + 410/403 重签 + 流式进度)。
    // 此前这里是一条冻结挂载时签名 URL 的裸 <a>,消息渲染 >5min 后点击即 410 死链。
    return <SignedFileCard src={item.path} filename={item.filename} />;
  }
  if (item.kind === "video") {
    const videoSrc = item.mode === "direct" ? item.src : item.path;
    return <InlineVideoPlayer src={videoSrc} filename={item.filename} />;
  }
  if (item.kind === "image") {
    if (!url && !hasCachedImage) {
      return (
        <div className="flex h-24 w-32 items-center justify-center rounded-lg border border-border bg-hover text-xs text-faint">
          加载中…
        </div>
      );
    }
    return (
      <ZoomableImage
        src={url}
        alt={item.filename || "图片"}
        onError={onError}
        signPath={path}
        thumbWidth={thumbWidth}
        imgClassName="max-h-72 max-w-full rounded-lg border border-border object-contain"
      />
    );
  }
  if (!url) {
    return (
      <div className="flex h-24 w-32 items-center justify-center rounded-lg border border-border bg-hover text-xs text-faint">
        加载中…
      </div>
    );
  }
  if (item.kind === "audio") {
    return <AudioPlayer src={url} onError={onError} className="w-full max-w-sm" />;
  }
  return (
    <a
      href={url}
      target="_blank"
      rel="noreferrer"
      title={item.filename || "下载附件"}
      className="flex min-h-[38px] min-w-0 max-w-full items-center gap-2 rounded-lg border border-border bg-surface px-2.5 py-1.5 text-body text-fg no-underline transition-colors hover:border-border-strong hover:bg-hover"
    >
      <FileText size={14} aria-hidden className="shrink-0 text-muted" />
      <span className="min-w-0 flex-1 truncate">{item.filename || "下载附件"}</span>
    </a>
  );
}

/** 一组 MediaRef 的渲染（用户消息附件、模型回带媒体）。 */
export function Media({ media, className }: { media: MediaRef[]; className?: string }) {
  if (!media || media.length === 0) return null;
  return (
    <div className={cn("mt-2 flex w-full min-w-0 max-w-full flex-wrap gap-2", className)}>
      {Array.from(media.entries(), ([slot, m]) => (
        <MediaItem key={`${slot}:${m.kind}:${m.url ?? m.filename ?? ""}`} item={classifyMediaRef(m)} />
      ))}
    </div>
  );
}
