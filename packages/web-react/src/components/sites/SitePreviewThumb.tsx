import {
  Check,
  Copy,
  Database,
  ExternalLink,
  Globe,
  Layers,
  Lock,
  PauseCircle,
  Settings2,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { sitesApi } from "../../lib/sitesApi";
import type { AuthSession, UserSiteItem } from "../../lib/types";
import { cn } from "../../lib/utils";
import { StatusPill } from "../ui";

const THUMBNAIL_PENDING_RETRY_DELAY_MS = 3000;
const THUMBNAIL_PENDING_MAX_RETRIES = 2;

/**
 * 网站列表/画廊/详情轻量静态预览缩略图（零 iframe 开销）：
 * 以精致迷你浏览器窗口 + 按网站类型（全栈应用 / SPA / 静态展示页）渲染的结构化页面骨架缩影，
 * 既避免多 iframe 并行拉起卡顿，又在画廊网格中呈现清晰的产品质感；
 * 可选悬停浮层支持直达「访问网站 / 复制链接 / 管理详情」，触屏设备保持可见。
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
    accentBar: "bg-accent/80",
    accentSoft: "bg-accent-soft",
    accentMid: "bg-accent/35",
  },
  {
    accentBar: "bg-success/80",
    accentSoft: "bg-success-soft",
    accentMid: "bg-success/35",
  },
  {
    accentBar: "bg-warning/80",
    accentSoft: "bg-warning-soft",
    accentMid: "bg-warning/35",
  },
] as const;

export type SitePreviewKind = "fullstack" | "spa" | "static";

export function resolveSitePreviewKind(site: Pick<UserSiteItem, "hasServerApi" | "spaMode">): SitePreviewKind {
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
}) {
  const hostLabel =
    site.customDomain && site.customDomainStatus === "verified"
      ? site.customDomain
      : `${site.slug}.${baseDomain}`;
  const kind = resolveSitePreviewKind(site);
  const palette = PALETTES[slugPaletteIndex(site.slug)]!;
  const isDisabled = site.visibility === "disabled";
  const isPassword = site.visibility === "password";
  const hasQuickActions = !compact && Boolean(onVisit || onCopyUrl || onManage);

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

  const revKey =
    thumbnailVersion !== undefined && thumbnailVersion !== ""
      ? `${site.edgeRevision}-${thumbnailVersion}`
      : String(site.edgeRevision);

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
          if (attempt < THUMBNAIL_PENDING_MAX_RETRIES) {
            retryTimer = setTimeout(() => {
              retryTimer = null;
              if (alive) {
                void load(attempt + 1);
              }
            }, THUMBNAIL_PENDING_RETRY_DELAY_MS);
          }
          return;
        }
        revokeOwnedUrl();
        setThumbUrl(null);
      } catch {
        // 加载失败、取消或鉴权异常时静默保留线框骨架，避免卡片白屏闪烁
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

  const statusTone =
    site.visibility === "public"
      ? "done"
      : isPassword
        ? "attention"
        : "idle";

  const showRealImage = Boolean(thumbUrl && !imgError);

  return (
    <div
      ref={containerRef}
      data-testid="site-preview-thumb"
      data-site-kind={kind}
      data-has-cover={showRealImage ? "true" : "false"}
      className={cn(
        "relative flex aspect-[16/10] w-full flex-col overflow-hidden rounded-xl border border-border/80 bg-surface shadow-2xs",
        className,
      )}
    >
      {/* 微型浏览器顶栏 */}
      <div
        className={cn(
          "flex shrink-0 items-center gap-1.5 border-b border-border/70 bg-bg/85",
          compact ? "px-1.5 py-1" : "px-2.5 py-1.5",
        )}
      >
        <span aria-hidden="true" className="flex shrink-0 items-center gap-1">
          <span className={cn("rounded-full bg-border-strong", compact ? "size-1" : "size-1.5")} />
          <span className={cn("rounded-full bg-border-strong", compact ? "size-1" : "size-1.5")} />
          <span className={cn("rounded-full bg-border-strong", compact ? "size-1" : "size-1.5")} />
        </span>

        {!compact && (
          <span
            className="min-w-0 flex-1 truncate rounded-sm border border-border/60 bg-surface px-2 py-0.5 font-mono text-micro leading-tight text-muted"
            title={hostLabel}
          >
            {hostLabel}
          </span>
        )}

        <StatusPill tone={statusTone} variant="dot" decorative className="ml-auto" />
      </div>

      {/* 结构化页面微缩骨架画布 */}
      <div
        className={cn(
          "relative flex min-h-0 flex-1 flex-col overflow-hidden bg-bg/45",
          compact ? "p-1.5" : "p-3",
        )}
      >
        <div
          aria-hidden="true"
          className={cn(
            "flex min-h-0 flex-1 flex-col",
            (isPassword || isDisabled) && "opacity-45",
          )}
        >
          {kind === "fullstack" ? (
            /* 全栈应用骨架：侧边栏 + 顶部 KPI + 柱状图 */
            <div className={cn("grid min-h-0 flex-1 grid-cols-[24%_1fr]", compact ? "gap-1" : "gap-2")}>
              <div className="flex flex-col gap-1 rounded-sm border border-border/60 bg-bg/75 p-1.5">
                <div className={cn("h-1.5 w-3/4 rounded-full", palette.accentBar)} />
                <div className="mt-0.5 h-1 w-full rounded-full bg-border-strong/60" />
                <div className="h-1 w-4/5 rounded-full bg-border-strong/45" />
                <div className="h-1 w-2/3 rounded-full bg-border-strong/40" />
              </div>
              <div className="flex min-h-0 flex-col gap-1.5">
                <div className={cn("grid grid-cols-3", compact ? "gap-1" : "gap-1.5")}>
                  <div className="rounded-sm border border-border/60 bg-surface p-1.5">
                    <div className="h-1 w-1/2 rounded-full bg-border-strong/55" />
                    <div className={cn("mt-1 h-1.5 w-3/4 rounded-full", palette.accentBar)} />
                  </div>
                  <div className="rounded-sm border border-border/60 bg-surface p-1.5">
                    <div className="h-1 w-1/2 rounded-full bg-border-strong/55" />
                    <div className="mt-1 h-1.5 w-2/3 rounded-full bg-fg/40" />
                  </div>
                  <div className="rounded-sm border border-border/60 bg-surface p-1.5">
                    <div className="h-1 w-1/2 rounded-full bg-border-strong/55" />
                    <div className="mt-1 h-1.5 w-1/2 rounded-full bg-fg/35" />
                  </div>
                </div>
                <div className="flex min-h-0 flex-1 items-end gap-1 rounded-sm border border-border/60 bg-surface px-2 pb-1.5 pt-2">
                  <span className={cn("h-[42%] flex-1 rounded-t-xs", palette.accentSoft)} />
                  <span className={cn("h-[68%] flex-1 rounded-t-xs", palette.accentMid)} />
                  <span className={cn("h-[52%] flex-1 rounded-t-xs", palette.accentSoft)} />
                  <span className={cn("h-[88%] flex-1 rounded-t-xs", palette.accentBar)} />
                  <span className={cn("h-[64%] flex-1 rounded-t-xs", palette.accentMid)} />
                  <span className={cn("h-[78%] flex-1 rounded-t-xs", palette.accentBar)} />
                </div>
              </div>
            </div>
          ) : kind === "spa" ? (
            /* SPA 应用骨架：顶导 + 交互双栏工作台 */
            <div className={cn("flex min-h-0 flex-1 flex-col", compact ? "gap-1" : "gap-1.5")}>
              <div className="flex items-center justify-between rounded-sm border border-border/60 bg-surface px-2 py-1">
                <div className="flex items-center gap-1">
                  <span className={cn("size-2 rounded-xs", palette.accentBar)} />
                  <span className="h-1 w-10 rounded-full bg-fg/45" />
                </div>
                <div className="flex items-center gap-1">
                  <span className="h-1 w-5 rounded-full bg-border-strong/60" />
                  <span className={cn("h-2 w-6 rounded-full", palette.accentSoft)} />
                </div>
              </div>
              <div className={cn("grid min-h-0 flex-1 grid-cols-[1.25fr_1fr]", compact ? "gap-1" : "gap-1.5")}>
                <div className="flex flex-col justify-between rounded-sm border border-border/60 bg-surface p-2">
                  <div className="space-y-1">
                    <div className="h-1.5 w-3/4 rounded-full bg-fg/55" />
                    <div className="h-1 w-full rounded-full bg-border-strong/50" />
                    <div className="h-1 w-4/5 rounded-full bg-border-strong/40" />
                  </div>
                  <div className="flex gap-1 pt-1">
                    <span className={cn("h-2.5 w-10 rounded-full", palette.accentBar)} />
                    <span className="h-2.5 w-8 rounded-full bg-hover" />
                  </div>
                </div>
                <div className="flex flex-col gap-1">
                  <div className={cn("flex-1 rounded-sm border border-border/50 p-1.5", palette.accentSoft)}>
                    <div className={cn("h-1 w-2/3 rounded-full", palette.accentBar)} />
                  </div>
                  <div className="flex-1 rounded-sm border border-border/60 bg-surface p-1.5">
                    <div className="h-1 w-3/4 rounded-full bg-border-strong/60" />
                  </div>
                </div>
              </div>
            </div>
          ) : (
            /* 静态展示页骨架：居中 Hero + CTA + 三列 Bento 卡片 */
            <div className={cn("flex min-h-0 flex-1 flex-col justify-between", compact ? "gap-1" : "gap-2")}>
              <div className="flex flex-col items-center gap-1 pt-0.5 text-center">
                <span className={cn("h-1.5 w-8 rounded-full", palette.accentMid)} />
                <span className="h-2 w-2/3 rounded-full bg-fg/55" />
                <span className="h-1 w-1/2 rounded-full bg-border-strong/55" />
                {!compact && <span className={cn("mt-0.5 h-3 w-14 rounded-full", palette.accentBar)} />}
              </div>
              <div className={cn("grid grid-cols-3", compact ? "gap-1" : "gap-1.5")}>
                <div className="h-7 rounded-sm border border-border/60 bg-surface p-1.5">
                  <div className={cn("h-1 w-1/2 rounded-full", palette.accentBar)} />
                  <div className="mt-1 h-1 w-4/5 rounded-full bg-border-strong/45" />
                </div>
                <div className="h-7 rounded-sm border border-border/60 bg-surface p-1.5">
                  <div className="h-1 w-1/2 rounded-full bg-fg/40" />
                  <div className="mt-1 h-1 w-3/4 rounded-full bg-border-strong/45" />
                </div>
                <div className="h-7 rounded-sm border border-border/60 bg-surface p-1.5">
                  <div className="h-1 w-1/2 rounded-full bg-fg/40" />
                  <div className="mt-1 h-1 w-4/5 rounded-full bg-border-strong/45" />
                </div>
              </div>
            </div>
          )}
        </div>

        {/* 真实首页封面（覆盖在线框骨架之上；加载中/缺失/失败无缝回落线框） */}
        {showRealImage && thumbUrl && (
          <img
            data-testid="site-preview-image"
            src={thumbUrl}
            alt={`${site.title} 首页封面`}
            decoding="async"
            onError={() => setImgError(true)}
            className={cn(
              "pointer-events-none absolute inset-0 z-[1] h-full w-full select-none object-cover object-top",
              (isPassword || isDisabled) && "opacity-45",
            )}
          />
        )}

        {/* 右下角类型角标（非紧凑态且公开态展示） */}
        {!compact && site.visibility === "public" && (
          <span className="pointer-events-none absolute bottom-2 right-2 z-10 inline-flex items-center gap-1 rounded-full border border-border/80 bg-surface/92 px-2 py-0.5 text-micro font-medium text-muted shadow-2xs backdrop-blur-xs">
            {kind === "fullstack" ? (
              <>
                <Database size={10} className="text-accent" aria-hidden="true" />
                全栈应用
              </>
            ) : kind === "spa" ? (
              <>
                <Layers size={10} className="text-accent" aria-hidden="true" />
                SPA 应用
              </>
            ) : (
              <>
                <Globe size={10} className="text-muted" aria-hidden="true" />
                静态网站
              </>
            )}
          </span>
        )}

        {/* 口令保护 / 已下线居中遮罩 */}
        {!compact && (isPassword || isDisabled) && (
          <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center bg-bg/35 backdrop-blur-[1px]">
            <span className="inline-flex items-center gap-1.5 rounded-full border border-border bg-surface/95 px-2.5 py-1 text-caption font-medium text-muted shadow-soft">
              {isPassword ? (
                <>
                  <Lock size={12} className="text-warning" aria-hidden="true" />
                  口令保护
                </>
              ) : (
                <>
                  <PauseCircle size={12} className="text-faint" aria-hidden="true" />
                  已下线
                </>
              )}
            </span>
          </div>
        )}

        {/* 悬停快捷操作浮层（访问网站 / 复制链接 / 管理详情；触屏默认可见） */}
        {hasQuickActions && (
          <div
            data-testid="site-thumb-actions"
            className="absolute inset-x-0 bottom-0 z-20 flex items-center justify-center gap-1.5 bg-gradient-to-t from-surface/95 via-surface/88 to-transparent px-2 pb-2 pt-5 opacity-0 transition-opacity duration-150 group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100"
          >
            {onVisit && !isDisabled && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onVisit();
                }}
                className="inline-flex h-7 items-center gap-1 rounded-full border border-border-strong/70 bg-surface px-2.5 text-caption font-medium text-fg shadow-xs transition-colors hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-9"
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
                className="inline-flex h-7 items-center gap-1 rounded-full border border-border-strong/70 bg-surface px-2.5 text-caption font-medium text-fg shadow-xs transition-colors hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-9"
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
                className="inline-flex h-7 items-center gap-1 rounded-full bg-primary px-2.5 text-caption font-medium text-primary-fg shadow-xs transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-9"
              >
                <Settings2 size={11} aria-hidden="true" />
                管理详情
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
