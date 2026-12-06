import {
  Check,
  Copy,
  ExternalLink,
  Lock,
  PauseCircle,
  RefreshCw,
  Settings2,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { sitesApi } from "../../lib/sitesApi";
import type { AuthSession, UserSiteItem } from "../../lib/types";
import { cn } from "../../lib/utils";

/** 指数退避轮询间隔（2s → 3s → 5s → 8s，总覆盖 18s，大于后端 15s 截图超时） */
export const THUMBNAIL_PENDING_RETRY_DELAYS_MS = [2000, 3000, 5000, 8000] as const;

/**
 * 网站封面缩略图（零 iframe 开销）：
 * - 有真实首页封面时，展示纯净满幅 16:10 封面截图；
 * - 无真实封面时，回落至克制的抽象编辑感微缩网页骨架（按网站形态区分微妙结构，不暴露技术标签）；
 * - 桌面端悬停/聚焦时优雅浮现快捷操作条与刷新按钮，触屏移动端保持封面纯净无遮挡。
 */
function slugPaletteIndex(slug: string): number {
  let h = 0;
  for (let i = 0; i < slug.length; i += 1) {
    h = (h * 31 + slug.charCodeAt(i)) >>> 0;
  }
  return h % 3;
}

const PALETTES = [
  {
    accentBar: "bg-accent/75",
    accentSoft: "bg-accent-soft",
    accentMid: "bg-accent/35",
  },
  {
    accentBar: "bg-success/75",
    accentSoft: "bg-success-soft",
    accentMid: "bg-success/35",
  },
  {
    accentBar: "bg-warning/75",
    accentSoft: "bg-warning-soft",
    accentMid: "bg-warning/35",
  },
] as const;

export type SitePreviewKind = "fullstack" | "spa" | "static";

export function resolveSitePreviewKind(
  site: Pick<UserSiteItem, "hasServerApi" | "spaMode">,
): SitePreviewKind {
  if (site.hasServerApi) return "fullstack";
  if (site.spaMode) return "spa";
  return "static";
}

export function SitePreviewThumb({
  site,
  baseDomain,
  auth,
  thumbnailVersion,
  className,
  compact = false,
  copied = false,
  onVisit,
  onCopyUrl,
  onManage,
  onRefresh,
  refreshing = false,
}: {
  site: UserSiteItem;
  baseDomain: string;
  auth?: AuthSession;
  thumbnailVersion?: number | string;
  className?: string;
  compact?: boolean;
  copied?: boolean;
  onVisit?: () => void;
  onCopyUrl?: () => void;
  onManage?: () => void;
  onRefresh?: () => void;
  refreshing?: boolean;
}) {
  void baseDomain;
  const kind = resolveSitePreviewKind(site);
  const palette = PALETTES[slugPaletteIndex(site.slug)]!;
  const isDisabled = site.visibility === "disabled";
  const isPassword = site.visibility === "password";
  const hasQuickActions = !compact && Boolean(onVisit || onCopyUrl || onManage);
  const showRefreshButton = Boolean(onRefresh) && !compact && !isDisabled;

  const hasIO = typeof IntersectionObserver !== "undefined";
  const [inView, setInView] = useState<boolean>(() => !hasIO);
  const [thumbUrl, setThumbUrl] = useState<string | null>(null);
  const [imgError, setImgError] = useState(false);

  const observerRef = useRef<IntersectionObserver | null>(null);
  const ownedUrlRef = useRef<string | null>(null);
  const lastSlugRef = useRef<string>(site.slug);

  const revokeOwnedUrl = useCallback(() => {
    if (ownedUrlRef.current) {
      URL.revokeObjectURL(ownedUrlRef.current);
      ownedUrlRef.current = null;
    }
  }, []);

  const containerRef = useCallback(
    (node: HTMLDivElement | null) => {
      if (observerRef.current) {
        observerRef.current.disconnect();
        observerRef.current = null;
      }
      if (!node || !auth || !hasIO) return;
      const io = new IntersectionObserver(
        (entries) => {
          if (entries.some((entry) => entry.isIntersecting)) {
            setInView(true);
            io.disconnect();
            observerRef.current = null;
          }
        },
        { rootMargin: "240px" },
      );
      io.observe(node);
      observerRef.current = io;
    },
    [auth, hasIO],
  );

  useEffect(() => {
    return () => {
      observerRef.current?.disconnect();
      observerRef.current = null;
      revokeOwnedUrl();
    };
  }, [revokeOwnedUrl]);

  const revParts = [String(site.edgeRevision)];
  if (site.thumbnailUpdatedAt) {
    revParts.push(site.thumbnailUpdatedAt);
  }
  if (thumbnailVersion !== undefined && thumbnailVersion !== "") {
    revParts.push(String(thumbnailVersion));
  }
  const revKey = revParts.join("-");

  useEffect(() => {
    if (lastSlugRef.current !== site.slug) {
      lastSlugRef.current = site.slug;
      revokeOwnedUrl();
      setThumbUrl(null);
      setImgError(false);
    }
    if (!auth || !inView) return;

    let alive = true;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let controller: AbortController | null = null;

    const load = async (attempt: number) => {
      controller = new AbortController();
      try {
        const result = await sitesApi.fetchSiteThumbnail(
          auth,
          site.slug,
          revKey,
          controller.signal,
        );
        if (!alive) return;
        if (result.status === "ready") {
          const nextUrl = URL.createObjectURL(result.blob);
          revokeOwnedUrl();
          ownedUrlRef.current = nextUrl;
          setImgError(false);
          setThumbUrl(nextUrl);
          return;
        }
        if (result.status === "pending") {
          const nextDelay = THUMBNAIL_PENDING_RETRY_DELAYS_MS[attempt];
          if (nextDelay !== undefined) {
            retryTimer = setTimeout(() => {
              retryTimer = null;
              if (alive) {
                void load(attempt + 1);
              }
            }, nextDelay);
          }
          return;
        }
        revokeOwnedUrl();
        setThumbUrl(null);
      } catch {
        // 加载失败、取消或鉴权异常时静默保留抽象骨架，避免卡片白屏闪烁
      }
    };

    void load(0);

    return () => {
      alive = false;
      if (retryTimer !== null) {
        clearTimeout(retryTimer);
      }
      controller?.abort();
    };
  }, [auth, inView, site.slug, revKey, revokeOwnedUrl]);

  const showRealImage = Boolean(thumbUrl && !imgError);

  return (
    <div
      ref={containerRef}
      data-testid="site-preview-thumb"
      data-site-kind={kind}
      data-has-cover={showRealImage ? "true" : "false"}
      className={cn(
        "group/thumb relative aspect-[16/10] w-full overflow-hidden rounded-xl border border-border/75 bg-bg/70 shadow-2xs transition-[border-color,box-shadow] duration-200 ease-standard",
        className,
      )}
    >
      {/* 抽象编辑感微缩网页骨架（无真实封面时展示；真实封面就绪后无缝铺满覆盖） */}
      <div
        aria-hidden="true"
        className={cn(
          "flex h-full w-full flex-col",
          compact ? "p-1.5" : "p-3.5",
          (isPassword || isDisabled) && "opacity-45",
        )}
      >
        {kind === "fullstack" ? (
          <div className={cn("grid min-h-0 flex-1 grid-cols-[22%_1fr]", compact ? "gap-1" : "gap-2.5")}>
            <div className="flex flex-col gap-1.5 rounded-lg border border-border/50 bg-surface/85 p-2">
              <span className={cn("h-1.5 w-3/4 rounded-xs", palette.accentBar)} />
              <span className="mt-1 h-1 w-full rounded-xs bg-border-strong/55" />
              <span className="h-1 w-4/5 rounded-xs bg-border-strong/40" />
              <span className="h-1 w-2/3 rounded-xs bg-border-strong/35" />
            </div>
            <div className={cn("flex min-h-0 flex-col", compact ? "gap-1" : "gap-2")}>
              <div className={cn("grid grid-cols-3", compact ? "gap-1" : "gap-1.5")}>
                <div className="rounded-md border border-border/50 bg-surface/90 p-1.5">
                  <span className="block h-1 w-1/2 rounded-xs bg-border-strong/50" />
                  <span className={cn("mt-1.5 block h-1.5 w-3/4 rounded-xs", palette.accentBar)} />
                </div>
                <div className="rounded-md border border-border/50 bg-surface/90 p-1.5">
                  <span className="block h-1 w-1/2 rounded-xs bg-border-strong/50" />
                  <span className="mt-1.5 block h-1.5 w-2/3 rounded-xs bg-fg/35" />
                </div>
                <div className="rounded-md border border-border/50 bg-surface/90 p-1.5">
                  <span className="block h-1 w-1/2 rounded-xs bg-border-strong/50" />
                  <span className="mt-1.5 block h-1.5 w-1/2 rounded-xs bg-fg/30" />
                </div>
              </div>
              <div className="flex min-h-0 flex-1 items-end gap-1.5 rounded-lg border border-border/50 bg-surface/90 px-2.5 pb-2 pt-3">
                <span className={cn("h-[38%] flex-1 rounded-t-xs", palette.accentSoft)} />
                <span className={cn("h-[66%] flex-1 rounded-t-xs", palette.accentMid)} />
                <span className={cn("h-[52%] flex-1 rounded-t-xs", palette.accentSoft)} />
                <span className={cn("h-[88%] flex-1 rounded-t-xs", palette.accentBar)} />
                <span className={cn("h-[64%] flex-1 rounded-t-xs", palette.accentMid)} />
                <span className={cn("h-[78%] flex-1 rounded-t-xs", palette.accentBar)} />
              </div>
            </div>
          </div>
        ) : kind === "spa" ? (
          <div className={cn("flex min-h-0 flex-1 flex-col", compact ? "gap-1" : "gap-2")}>
            <div className="flex items-center justify-between rounded-md border border-border/50 bg-surface/85 px-2.5 py-1.5">
              <span className={cn("h-1.5 w-10 rounded-xs", palette.accentBar)} />
              <div className="flex items-center gap-1.5">
                <span className="h-1 w-6 rounded-xs bg-border-strong/55" />
                <span className={cn("h-2 w-7 rounded-xs", palette.accentSoft)} />
              </div>
            </div>
            <div className={cn("grid min-h-0 flex-1 grid-cols-[1.3fr_1fr]", compact ? "gap-1" : "gap-2")}>
              <div className="flex flex-col justify-between rounded-lg border border-border/50 bg-surface/90 p-2.5">
                <div className="space-y-1.5">
                  <span className="block h-2 w-3/4 rounded-xs bg-fg/45" />
                  <span className="block h-1 w-full rounded-xs bg-border-strong/45" />
                  <span className="block h-1 w-4/5 rounded-xs bg-border-strong/35" />
                </div>
                <div className="flex gap-1.5 pt-1">
                  <span className={cn("h-2.5 w-11 rounded-sm", palette.accentBar)} />
                  <span className="h-2.5 w-8 rounded-sm bg-hover" />
                </div>
              </div>
              <div className={cn("flex flex-col", compact ? "gap-1" : "gap-1.5")}>
                <div className={cn("flex-1 rounded-lg border border-border/45 p-2", palette.accentSoft)}>
                  <span className={cn("block h-1.5 w-2/3 rounded-xs", palette.accentBar)} />
                </div>
                <div className="flex-1 rounded-lg border border-border/50 bg-surface/90 p-2">
                  <span className="block h-1 w-3/4 rounded-xs bg-border-strong/50" />
                </div>
              </div>
            </div>
          </div>
        ) : (
          <div className={cn("flex min-h-0 flex-1 flex-col justify-between", compact ? "gap-1" : "gap-2.5")}>
            <div className="flex flex-1 flex-col items-center justify-center gap-1.5 rounded-lg border border-border/45 bg-surface/90 px-3 py-2 text-center">
              <span className={cn("h-1.5 w-8 rounded-xs", palette.accentMid)} />
              <span className="h-2 w-3/5 rounded-xs bg-fg/45" />
              <span className="h-1 w-2/5 rounded-xs bg-border-strong/50" />
              {!compact && <span className={cn("mt-1 h-3 w-14 rounded-sm", palette.accentBar)} />}
            </div>
            <div className={cn("grid grid-cols-3", compact ? "gap-1" : "gap-2")}>
              <div className="h-7 rounded-md border border-border/50 bg-surface/85 p-1.5">
                <span className={cn("block h-1 w-1/2 rounded-xs", palette.accentBar)} />
                <span className="mt-1.5 block h-1 w-4/5 rounded-xs bg-border-strong/40" />
              </div>
              <div className="h-7 rounded-md border border-border/50 bg-surface/85 p-1.5">
                <span className="block h-1 w-1/2 rounded-xs bg-fg/35" />
                <span className="mt-1.5 block h-1 w-3/4 rounded-xs bg-border-strong/40" />
              </div>
              <div className="h-7 rounded-md border border-border/50 bg-surface/85 p-1.5">
                <span className="block h-1 w-1/2 rounded-xs bg-fg/35" />
                <span className="mt-1.5 block h-1 w-4/5 rounded-xs bg-border-strong/40" />
              </div>
            </div>
          </div>
        )}
      </div>

      {/* 真实首页封面（满幅 16:10 呈现；加载中/缺失/失败无缝回落抽象骨架） */}
      {showRealImage && thumbUrl && (
        <img
          data-testid="site-preview-image"
          src={thumbUrl}
          alt={`${site.title} 首页封面`}
          decoding="async"
          onError={() => setImgError(true)}
          className={cn(
            "pointer-events-none absolute inset-0 z-[1] h-full w-full select-none object-cover object-top transition-transform duration-300 ease-standard group-hover:scale-[1.015]",
            (isPassword || isDisabled) && "opacity-45",
          )}
        />
      )}

      {/* 右上角封面刷新按钮（仅 refreshing 或桌面 hover/focus-within 时优雅浮现，触屏端不遮挡封面） */}
      {showRefreshButton && (
        <button
          type="button"
          data-testid="refresh-site-thumbnail-btn"
          aria-label="刷新封面"
          title={refreshing ? "正在刷新封面…" : "刷新封面"}
          disabled={refreshing}
          onClick={(e) => {
            e.stopPropagation();
            onRefresh?.();
          }}
          className={cn(
            "absolute right-2 top-2 z-20 inline-flex size-7 items-center justify-center rounded-full border border-border/80 bg-surface/90 text-fg shadow-soft backdrop-blur-md transition-all duration-150 ease-standard hover:bg-surface focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-70",
            refreshing
              ? "opacity-100"
              : "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 group-hover/thumb:opacity-100 group-focus-within/thumb:opacity-100 [@media(hover:none)]:hidden",
          )}
        >
          <RefreshCw
            size={12}
            aria-hidden="true"
            className={refreshing ? "animate-spin" : undefined}
          />
        </button>
      )}

      {/* 口令保护 / 已暂停居中遮罩 */}
      {!compact && (isPassword || isDisabled) && (
        <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center bg-bg/35 backdrop-blur-xs">
          <span className="inline-flex items-center gap-1.5 rounded-full border border-border bg-surface/95 px-3 py-1 text-caption font-medium text-muted shadow-soft">
            {isPassword ? (
              <>
                <Lock size={12} className="text-warning" aria-hidden="true" />
                口令保护
              </>
            ) : (
              <>
                <PauseCircle size={12} className="text-faint" aria-hidden="true" />
                已暂停
              </>
            )}
          </span>
        </div>
      )}

      {/* 桌面端悬停快捷操作浮层（触屏移动端彻底隐藏，避免遮挡 16:10 网站封面） */}
      {hasQuickActions && (
        <div
          data-testid="site-thumb-actions"
          className="absolute inset-x-0 bottom-0 z-20 flex translate-y-1 items-center justify-center gap-1.5 bg-gradient-to-t from-surface/95 via-surface/80 to-transparent px-2.5 pb-2.5 pt-7 opacity-0 transition-all duration-200 ease-standard group-hover:translate-y-0 group-hover:opacity-100 group-focus-within:translate-y-0 group-focus-within:opacity-100 group-hover/thumb:translate-y-0 group-hover/thumb:opacity-100 group-focus-within/thumb:translate-y-0 group-focus-within/thumb:opacity-100 [@media(hover:none)]:hidden"
        >
          {onVisit && !isDisabled && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onVisit();
              }}
              className="inline-flex h-7 items-center gap-1 rounded-full border border-border/80 bg-surface/95 px-2.5 text-caption font-medium text-fg shadow-soft backdrop-blur-md transition-colors hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <ExternalLink size={11} aria-hidden="true" />
              访问网站
            </button>
          )}
          {onCopyUrl && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onCopyUrl();
              }}
              className="inline-flex h-7 items-center gap-1 rounded-full border border-border/80 bg-surface/95 px-2.5 text-caption font-medium text-fg shadow-soft backdrop-blur-md transition-colors hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {copied ? (
                <Check size={11} className="text-success" aria-hidden="true" />
              ) : (
                <Copy size={11} aria-hidden="true" />
              )}
              {copied ? "已复制" : "复制链接"}
            </button>
          )}
          {onManage && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onManage();
              }}
              className="inline-flex h-7 items-center gap-1 rounded-full bg-primary px-2.5 text-caption font-medium text-primary-fg shadow-soft transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <Settings2 size={11} aria-hidden="true" />
              管理
            </button>
          )}
        </div>
      )}
    </div>
  );
}
