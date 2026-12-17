import { domainViews } from "../../hooks/domainViews";
import { lazy, useState } from "react";
import { useFreshSignedUrl, useMediaAuthKey, useSignedDownload, useSignedSrc } from "../../hooks/useSignedMedia";
export { MediaSignProvider, useMediaSigner, useFreshSignedUrl, useSignedDownload, useSignedSrc } from "../../hooks/useSignedMedia";
import { AlertCircle, Download, FileText, PanelRightOpen, Pencil, RotateCcw, X } from "lucide-react";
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
import { useTimelineEagerMedia } from "../../lib/chat/timelineEager";

// 首屏瘦身(2026-09-17 first-screen-budget 471.4KB > 460KB):全屏查看器及其三模式
// (ImageAnnotationEditor 圈选编辑 / ImageCommentMode / ImageResizeMode,合计 ≈11.5KB gzip)
// 只在用户点开大图时才需要,改 React.lazy 移出入口静态闭包。本模块(缩略图/签名/下载)仍是
// 时间线首屏同步渲染的一部分,不动。空闲期由 App.prefetchLazyCentersOnIdle 预取同一 chunk。
const ImageViewer = lazy(() => domainViews().imageViewer().then((m) => ({ default: m.ImageViewer })));

// 首屏瘦身(OCV5-765):活跃 <video> 播放层及其 ArkWeb 防遮挡 observer 只在点击播放时挂载，
// 懒加载移出入口静态闭包；若动态 import 失败则重建 lazy 包装，避免重试点击命中已失败缓存。
function createLazyInlineVideoActive() {
  return lazy(() =>
    import("../../lib/chat/InlineVideoActive").catch((err) => {
      InlineVideoActive = createLazyInlineVideoActive();
      throw err;
    }),
  );
}
let InlineVideoActive = createLazyInlineVideoActive();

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

/** markdown 行内/正文里的容器文件路径 → 可下载文件卡(doc-card)。非媒体文件(txt/docx/pdf/zip…)。
 * 经 /api/media-sign 把容器路径换成同源签名 URL；小文件原生 <a download>，大文件 fetch 流式带进度。 */
export function SignedFileCard({ src, filename, label }: { src?: string; filename?: string; label?: React.ReactNode }) {
  // resolved 只做占位门(容器冷启签不出→不可点)与锚点 href 装饰;真正的下载 URL 由
  // useSignedDownload 在**点击时**解析(挂载时 URL 5min 即过期,冻结它=410 死循环)。
  const { url: resolved } = useSignedSrc(typeof src === "string" ? src : null);
  const name = (filename || (typeof src === "string" ? src.split("/").pop() : "") || "文件").trim();
  const { state, start, cancel, direct } = useSignedDownload(typeof src === "string" ? src : null, name);

  const fileIcon = (
    <span className="flex size-8 shrink-0 items-center justify-center rounded-md bg-accent-soft text-accent">
      <FileText size={16} />
    </span>
  );
  const nameLabel = (
    <span className="min-w-0 flex-1 truncate text-body text-fg" title={typeof label === "string" ? label : name}>
      {label ?? name}
    </span>
  );

  // 未签名(容器冷启)：占位，不可点。
  if (!resolved) {
    return (
      <span
        className="my-1.5 inline-flex min-w-0 max-w-full items-center gap-2.5 rounded-lg border border-border bg-surface px-3 py-2"
        title="文件准备中…(容器冷启时稍候)"
      >
        {fileIcon}
        {nameLabel}
        <Download size={15} className="shrink-0 text-faint" />
      </span>
    );
  }

  // 下载中：细进度条 + 百分比 + 取消（移动端 h-1.5 条 + ≥h-7 取消目标，进度可见）。
  if (state.phase === "downloading") {
    const pct = downloadPercent(state.loaded, state.total);
    return (
      <span className="my-1.5 inline-flex w-full min-w-0 max-w-[min(320px,100%)] flex-col gap-1.5 rounded-lg border border-border bg-surface px-3 py-2">
        <span className="flex min-w-0 items-center gap-2.5">
          {fileIcon}
          {nameLabel}
          <button
            type="button"
            onClick={cancel}
            aria-label="取消下载"
            className="flex size-7 shrink-0 items-center justify-center rounded-md text-faint hover:text-danger"
          >
            <X size={15} />
          </button>
        </span>
        <span className="flex items-center gap-2">
          <span className="h-1.5 flex-1 overflow-hidden rounded-full bg-hover"
            role="progressbar" aria-label={`下载 ${name}`} tabIndex={0}
            aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct ?? undefined}>
            {/* total 未知时不确定态(1/3 宽脉冲)；已知则按百分比推进 */}
            <span
              className={cn(
                "block h-full rounded-full bg-accent transition-[width] duration-150",
                pct == null && "oc-indeterminate-bar w-1/3",
              )}
              style={pct != null ? { width: `${pct}%` } : undefined}
            />
          </span>
          <span className="shrink-0 text-caption tabular-nums text-muted">
            {pct != null ? `${pct}%` : formatBytes(state.loaded)}
          </span>
        </span>
      </span>
    );
  }

  // 失败：下载失败 + 重试 + 直接下载（原生兜底：iOS blob 异常等不可检测场景的逃生门）。
  if (state.phase === "error") {
    return (
      <span className="my-1.5 inline-flex min-w-0 max-w-full flex-col gap-1.5 rounded-lg border border-danger/40 bg-surface px-3 py-2">
        <span className="flex min-w-0 items-center gap-2.5">
          <span className="flex size-8 shrink-0 items-center justify-center rounded-md bg-danger/10 text-danger">
            <AlertCircle size={16} />
          </span>
          {nameLabel}
        </span>
        <span className="flex items-center gap-3 pl-[42px] text-meta">
          <span className="text-danger">下载失败</span>
          <button
            type="button"
            onClick={() => void start()}
            className="flex h-6 items-center gap-1 font-medium text-accent hover:underline"
          >
            <RotateCcw size={12} /> 继续
          </button>
          <a
            {...downloadLinkProps(direct)}
            className="flex h-6 items-center font-medium text-muted no-underline hover:text-fg hover:underline"
          >
            直接下载
          </a>
        </span>
      </span>
    );
  }

  // idle：href 不暴露挂载态 signed URL（右键/长按另存会拿到 5min 后的 410 JSON）。
  // 左键/右键/辅助键一律走 start()（点击时重签）；容器路径同步提供「工作台预览」直达右侧 Workbench。
  const canOpenInWorkbench = typeof src === "string" && src.startsWith("/");
  if (!canOpenInWorkbench) {
    return (
      <a
        data-product-feature={PRODUCT_CAPABILITIES.artifacts.id}
        {...downloadLinkProps(start)}
        className="my-1.5 inline-flex min-w-0 max-w-full items-center gap-2.5 rounded-lg border border-border bg-surface px-3 py-2 no-underline transition-colors hover:border-border-strong hover:bg-hover"
      >
        {fileIcon}
        {nameLabel}
        <Download size={15} className="shrink-0 text-muted" />
      </a>
    );
  }
  return (
    <span className="my-1.5 inline-flex min-w-0 max-w-full items-center gap-1 rounded-lg border border-border bg-surface pr-1.5 transition-colors hover:border-border-strong">
      <a
        data-product-feature={PRODUCT_CAPABILITIES.artifacts.id}
        {...downloadLinkProps(start)}
        className="inline-flex min-w-0 flex-1 items-center gap-2.5 rounded-l-lg px-3 py-2 no-underline transition-colors hover:bg-hover [@media(hover:none)]:min-h-11"
      >
        {fileIcon}
        {nameLabel}
        <Download size={15} className="shrink-0 text-muted" />
      </a>
      <button
        type="button"
        data-testid="signed-file-workbench-preview"
        aria-label={`在右侧工作台预览 ${name}`}
        title="在右侧工作台预览"
        onClick={() =>
          dispatchOpenInWorkbench({
            path: src,
            title: name,
            tab: "outputs",
          })
        }
        className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md bg-accent-soft px-2 text-caption font-medium text-accent outline-none transition-colors hover:bg-accent/20 focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11 [@media(hover:none)]:px-3"
      >
        <PanelRightOpen size={13} aria-hidden />
        工作台预览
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
        className="flex min-w-0 max-w-full items-center gap-1.5 rounded-lg border border-border bg-surface px-3 py-2 text-sm text-muted"
        title={item.filename || "附件"}
      >
        <FileText size={15} className="shrink-0" />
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
      className="flex min-w-0 max-w-full items-center gap-1.5 rounded-lg border border-border bg-surface px-3 py-2 text-sm text-fg hover:bg-hover"
    >
      <FileText size={15} className="shrink-0" />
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
