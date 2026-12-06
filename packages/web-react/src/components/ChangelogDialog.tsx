import * as RD from "@radix-ui/react-dialog";
import { Lightbulb, X, ZoomIn } from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { formatChangelogVersion } from "../hooks/useChangelog";
import type {
  ChangelogCategory,
  ChangelogHighlight,
  ChangelogMedia,
  ChangelogRelease,
  ChangelogResponse,
} from "../lib/api";
import { cn } from "../lib/utils";
import { Badge, Button, Modal, Notice, Skeleton, StatusPill } from "./ui";
import { AtelierLazyIcon } from "./ui/AtelierLazyIcons";

type FilterCategory = "all" | ChangelogCategory;

const FILTER_OPTIONS: ReadonlyArray<{ id: FilterCategory; label: string }> = [
  { id: "all", label: "全部" },
  { id: "feature", label: "新功能" },
  { id: "improvement", label: "体验优化" },
  { id: "fix", label: "问题修复" },
];

const CATEGORY_META: Record<
  ChangelogCategory,
  { label: string; tone: "accent" | "info" | "success" }
> = {
  feature: { label: "新功能", tone: "accent" },
  improvement: { label: "体验优化", tone: "info" },
  fix: { label: "问题修复", tone: "success" },
};

export function formatReleaseDate(dateStr: string): string {
  const trimmed = dateStr.trim();
  const match = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(trimmed);
  if (!match) return trimmed;
  const year = Number.parseInt(match[1], 10);
  const month = Number.parseInt(match[2], 10);
  const day = Number.parseInt(match[3], 10);
  if (!Number.isFinite(year) || !Number.isFinite(month) || !Number.isFinite(day)) return trimmed;
  return `${year}年${month}月${day}日`;
}

function ChangelogMediaCard({
  media,
  compact = false,
  onInspect,
}: {
  media: ChangelogMedia;
  compact?: boolean;
  onInspect: (media: ChangelogMedia) => void;
}) {
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const failed = failedSrc === media.src;

  if (failed || !media.src.trim()) return null;

  return (
    <figure className={cn(compact ? "mt-3" : "mt-4")}>
      <button
        type="button"
        onClick={() => onInspect(media)}
        aria-label={`放大查看：${media.alt || "更新配图"}`}
        className="group block w-full overflow-hidden rounded-xl border border-border bg-bg text-left shadow-soft outline-none transition-colors hover:border-border-strong focus-visible:ring-2 focus-visible:ring-ring"
      >
        <div className="relative aspect-[16/9] w-full overflow-hidden bg-surface">
          <img
            src={media.src}
            alt={media.alt}
            loading="lazy"
            onError={() => setFailedSrc(media.src)}
            className="h-full w-full object-cover transition-transform duration-300 ease-out group-hover:scale-[1.02]"
          />
          <span
            aria-hidden="true"
            className="pointer-events-none absolute bottom-2.5 right-2.5 inline-flex items-center gap-1 rounded-full border border-border/80 bg-elevated/90 px-2.5 py-1 text-caption font-medium text-fg shadow-xs backdrop-blur-sm transition-opacity duration-150 group-hover:bg-elevated"
          >
            <ZoomIn size={13} strokeWidth={1.8} />
            放大查看
          </span>
        </div>
        {media.caption && (
          <figcaption className="border-t border-border/60 bg-surface/80 px-3.5 py-2 text-caption leading-relaxed text-muted">
            {media.caption}
          </figcaption>
        )}
      </button>
    </figure>
  );
}

function HighlightCard({
  highlight,
  onInspect,
}: {
  highlight: ChangelogHighlight;
  onInspect: (media: ChangelogMedia) => void;
}) {
  const meta = CATEGORY_META[highlight.tag];
  return (
    <div className="rounded-xl border border-border/80 bg-surface p-4 transition-colors hover:border-border-strong/80">
      <div className="flex flex-wrap items-center gap-2">
        <Badge size="sm" tone={meta.tone}>
          {meta.label}
        </Badge>
        <h4 className="min-w-0 flex-1 text-body font-semibold leading-snug text-fg">
          {highlight.title}
        </h4>
      </div>
      <p className="mt-2 break-words text-body leading-relaxed text-muted">
        {highlight.description}
      </p>
      {highlight.tip && (
        <div className="mt-3 flex items-start gap-2 rounded-lg border border-border/60 bg-bg px-3 py-2 text-meta leading-relaxed text-muted">
          <Lightbulb
            size={14}
            strokeWidth={1.8}
            aria-hidden="true"
            className="mt-0.5 shrink-0 text-accent"
          />
          <p className="min-w-0 break-words">
            <span className="font-medium text-fg">怎么用：</span>
            {highlight.tip}
          </p>
        </div>
      )}
      {highlight.image && (
        <ChangelogMediaCard media={highlight.image} compact onInspect={onInspect} />
      )}
    </div>
  );
}

function ReleaseSkeleton() {
  return (
    <div className="space-y-8" data-testid="changelog-loading">
      {[0, 1].map((idx) => (
        <div key={idx} className="space-y-3 md:pl-7">
          <div className="flex items-center gap-2.5">
            <Skeleton className="h-5 w-20 rounded-full" />
            <Skeleton className="h-4 w-28" />
          </div>
          <Skeleton className="h-6 w-2/3" />
          <Skeleton className="h-4 w-full" />
          {idx === 0 && <Skeleton className="aspect-[16/9] w-full rounded-xl" />}
          <div className="space-y-2.5 pt-1">
            <Skeleton className="h-20 w-full rounded-xl" />
            <Skeleton className="h-16 w-full rounded-xl" />
          </div>
        </div>
      ))}
    </div>
  );
}

function ChangelogLightbox({
  media,
  onClose,
}: {
  media: ChangelogMedia;
  onClose: () => void;
}) {
  return (
    <RD.Root open onOpenChange={(next) => !next && onClose()}>
      <RD.Portal>
        <RD.Overlay
          data-testid="changelog-lightbox-overlay"
          onClick={onClose}
          className="fixed inset-0 z-[var(--z-viewer)] cursor-pointer bg-black/80 backdrop-blur-sm data-[state=open]:oc-backdrop-in data-[state=closed]:oc-backdrop-out"
        />
        <RD.Content
          aria-describedby={undefined}
          data-testid="changelog-lightbox"
          className="fixed left-1/2 top-1/2 z-[var(--z-viewer)] flex max-h-[calc(100dvh-2rem-env(safe-area-inset-top,0px)-env(safe-area-inset-bottom,0px))] w-fit max-w-[min(64rem,calc(100vw-2rem))] -translate-x-1/2 -translate-y-1/2 flex-col items-center gap-3 outline-none"
        >
          <RD.Title className="sr-only">{media.alt || "大图预览"}</RD.Title>
          <RD.Close asChild>
            <button
              type="button"
              aria-label="关闭大图预览"
              className="inline-flex min-h-11 min-w-11 self-end items-center justify-center rounded-full border border-border/60 bg-elevated/90 text-fg shadow-pop outline-none transition-colors hover:bg-elevated focus-visible:ring-2 focus-visible:ring-ring"
            >
              <X size={18} strokeWidth={1.85} />
            </button>
          </RD.Close>
          <img
            src={media.src}
            alt={media.alt}
            className="max-h-[76dvh] w-auto max-w-full rounded-xl border border-border/40 bg-surface object-contain shadow-float"
          />
          {(media.caption || media.alt) && (
            <p className="max-w-2xl rounded-lg border border-border/60 bg-elevated/95 px-3.5 py-2 text-center text-meta leading-relaxed text-fg shadow-soft">
              {media.caption || media.alt}
            </p>
          )}
        </RD.Content>
      </RD.Portal>
    </RD.Root>
  );
}

export type ChangelogDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  data: ChangelogResponse | null;
  loading?: boolean;
  error?: string | null;
  onRetry?: () => void;
};

export function ChangelogDialog({
  open,
  onOpenChange,
  data,
  loading = false,
  error = null,
  onRetry,
}: ChangelogDialogProps) {
  const [category, setCategory] = useState<FilterCategory>("all");
  const [lightbox, setLightbox] = useState<ChangelogMedia | null>(null);
  const lightboxOpenRef = useRef(false);
  lightboxOpenRef.current = Boolean(lightbox);
  const lightboxWasOpenAtPointerDownRef = useRef(false);

  useEffect(() => {
    if (!open) {
      setCategory("all");
      setLightbox(null);
      lightboxWasOpenAtPointerDownRef.current = false;
    }
  }, [open]);

  // 防止关闭顶层大图灯箱时，Radix 1.1.18 延迟到 click 阶段的 outside 监听级联关闭外层更新日志弹层（同 Modal OCV5-845）。
  useLayoutEffect(() => {
    if (!open) return;
    const onDocPointerDown = () => {
      lightboxWasOpenAtPointerDownRef.current = lightboxOpenRef.current;
    };
    document.addEventListener("pointerdown", onDocPointerDown, true);
    return () => {
      document.removeEventListener("pointerdown", onDocPointerDown, true);
    };
  }, [open]);

  const releases = data?.releases ?? [];
  const currentVersionLabel = formatChangelogVersion(
    data?.currentVersion || releases[0]?.version,
  );

  const categoryCounts = useMemo(() => {
    const counts: Record<FilterCategory, number> = {
      all: 0,
      feature: 0,
      improvement: 0,
      fix: 0,
    };
    for (const rel of releases) {
      const highlights = rel.highlights ?? [];
      if (highlights.length > 0) {
        counts.all += highlights.length;
        for (const h of highlights) {
          if (h.tag in counts) counts[h.tag] += 1;
        }
      } else if (rel.items && rel.items.length > 0) {
        counts.all += rel.items.length;
      }
    }
    return counts;
  }, [releases]);

  const filteredReleases = useMemo<
    Array<{
      release: ChangelogRelease;
      highlights: ChangelogHighlight[];
      items: string[];
      isLatest: boolean;
    }>
  >(() => {
    return releases
      .map((release, index) => {
        const isLatest =
          index === 0 || (Boolean(data?.currentVersion) && release.version === data?.currentVersion);
        const allHighlights = release.highlights ?? [];
        const matchedHighlights =
          category === "all"
            ? allHighlights
            : allHighlights.filter((h) => h.tag === category);
        const matchedItems = category === "all" ? (release.items ?? []) : [];
        return {
          release,
          highlights: matchedHighlights,
          items: matchedItems,
          isLatest,
        };
      })
      .filter((entry) => {
        if (category === "all") return true;
        return entry.highlights.length > 0;
      });
  }, [releases, category, data?.currentVersion]);

  const modalTitle = (
    <span className="inline-flex flex-wrap items-center gap-2.5">
      <span className="oc-icon-badge oc-icon-badge-accent size-7 rounded-md" aria-hidden="true">
        <AtelierLazyIcon name="changelog" size={15} />
      </span>
      <span className="text-title font-semibold tracking-tight text-fg">更新日志</span>
      {currentVersionLabel && (
        <span
          data-testid="changelog-current-version"
          className="rounded-md border border-border bg-bg px-2 py-0.5 font-mono text-caption font-medium tabular-nums text-muted"
        >
          {currentVersionLabel}
        </span>
      )}
    </span>
  );

  const filterToolbar = (
    <fieldset
      aria-label="按类别筛选更新内容"
      className="m-0 flex min-w-0 items-center gap-1.5 overflow-x-auto border-0 p-0 py-0.5"
    >
      {FILTER_OPTIONS.map((opt) => {
        const active = category === opt.id;
        const count = categoryCounts[opt.id];
        return (
          <button
            key={opt.id}
            type="button"
            aria-pressed={active}
            onClick={() => setCategory(opt.id)}
            className={cn(
              "oc-spring-press inline-flex min-h-8 shrink-0 items-center gap-1.5 rounded-full px-3 text-meta font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11",
              active
                ? "bg-primary text-primary-fg shadow-xs"
                : "text-muted hover:bg-hover hover:text-fg",
            )}
          >
            <span>{opt.label}</span>
            {data && count > 0 && (
              <span
                className={cn(
                  "font-mono text-micro tabular-nums",
                  active ? "text-primary-fg/80" : "text-faint",
                )}
              >
                {count}
              </span>
            )}
          </button>
        );
      })}
    </fieldset>
  );

  return (
    <>
      <Modal
        open={open}
        onOpenChange={(next) => {
          if (!next && lightboxOpenRef.current) {
            setLightbox(null);
            return;
          }
          onOpenChange(next);
        }}
        size="xl"
        fixedHeight
        mobile="fullscreen"
        title={modalTitle}
        description="看看从简最近为你带来了哪些新变化"
        toolbar={filterToolbar}
        bodyClassName="px-5 py-5 md:px-7 md:py-6"
        onEscapeKeyDown={(event) => {
          if (lightboxOpenRef.current) {
            event.preventDefault();
            setLightbox(null);
          }
        }}
        onPointerDownOutside={(event) => {
          if (lightboxOpenRef.current || lightboxWasOpenAtPointerDownRef.current) {
            event.preventDefault();
          }
        }}
      >
        {loading && !data ? (
          <ReleaseSkeleton />
        ) : error && !data ? (
          <div className="py-4">
            <Notice
              tone="failed"
              title="暂时无法加载更新日志"
              actions={onRetry ? [{ label: "重试", onClick: onRetry }] : undefined}
            >
              {error}
            </Notice>
          </div>
        ) : releases.length === 0 ? (
          <div
            data-testid="changelog-empty"
            className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-border bg-bg/50 px-6 py-14 text-center"
          >
            <span className="oc-icon-badge size-10 rounded-xl text-muted" aria-hidden="true">
              <AtelierLazyIcon name="changelog" size={20} />
            </span>
            <p className="mt-3.5 text-section font-semibold text-fg">暂无更新记录</p>
            <p className="mt-1 max-w-sm text-body leading-relaxed text-muted">
              产品有新变化时，会第一时间在这里同步给你。
            </p>
          </div>
        ) : filteredReleases.length === 0 ? (
          <div
            data-testid="changelog-filter-empty"
            className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-border bg-bg/50 px-6 py-12 text-center"
          >
            <p className="text-section font-semibold text-fg">当前分类下暂无更新记录</p>
            <p className="mt-1 text-body text-muted">
              可以切换到其他分类，或查看全部历史更新。
            </p>
            <Button
              type="button"
              size="sm"
              variant="secondary"
              className="mt-4 [@media(hover:none)]:min-h-11"
              onClick={() => setCategory("all")}
            >
              查看全部更新
            </Button>
          </div>
        ) : (
          <div className="relative space-y-8 md:space-y-10">
            <div
              aria-hidden="true"
              className="pointer-events-none absolute bottom-3 left-2 top-3 hidden w-px bg-border/80 md:block"
            />
            {filteredReleases.map(({ release, highlights, items, isLatest }) => {
              const versionLabel = formatChangelogVersion(release.version) ?? release.version;
              return (
                <article
                  key={release.version}
                  data-testid={`changelog-release-${release.version}`}
                  className="relative min-w-0 md:pl-8"
                >
                  <span
                    aria-hidden="true"
                    className={cn(
                      "hidden md:flex",
                      isLatest
                        ? "absolute left-0 top-1 size-4 items-center justify-center rounded-full border border-accent/40 bg-accent-soft"
                        : "absolute left-0.5 top-1.5 size-3 rounded-full border-2 border-border-strong bg-elevated",
                    )}
                  >
                    {isLatest && <StatusPill tone="running" variant="dot" size="sm" decorative />}
                  </span>

                  <header className="flex flex-wrap items-center gap-2">
                    <span
                      className={cn(
                        "inline-flex items-center rounded-full px-2.5 py-0.5 font-mono text-caption font-medium tabular-nums",
                        isLatest
                          ? "bg-accent-soft text-accent"
                          : "border border-border bg-bg text-muted",
                      )}
                    >
                      {versionLabel}
                    </span>
                    <time
                      dateTime={release.date}
                      className="text-meta tabular-nums text-faint"
                    >
                      {formatReleaseDate(release.date)}
                    </time>
                    {release.channel === "preview" && (
                      <Badge size="sm" tone="info">
                        抢先体验
                      </Badge>
                    )}
                  </header>

                  <h3 className="mt-2.5 break-words text-title font-semibold tracking-tight text-fg">
                    {release.title}
                  </h3>
                  {release.summary && (
                    <p className="mt-1.5 break-words text-body leading-relaxed text-muted">
                      {release.summary}
                    </p>
                  )}

                  {category === "all" && release.cover && (
                    <ChangelogMediaCard media={release.cover} onInspect={setLightbox} />
                  )}

                  {highlights.length > 0 && (
                    <div className="mt-4 space-y-3">
                      {highlights.map((highlight, idx) => (
                        <HighlightCard
                          key={`${release.version}-h-${idx}-${highlight.title}`}
                          highlight={highlight}
                          onInspect={setLightbox}
                        />
                      ))}
                    </div>
                  )}

                  {items.length > 0 && (
                    <ul className="mt-4 space-y-2 rounded-xl border border-border/70 bg-surface px-4 py-3.5 text-body leading-relaxed text-muted">
                      {items.map((item, idx) => (
                        <li
                          key={`${release.version}-item-${idx}`}
                          className="flex items-start gap-2.5 break-words"
                        >
                          <span
                            aria-hidden="true"
                            className="mt-2 size-1 shrink-0 rounded-full bg-border-strong"
                          />
                          <span className="min-w-0 flex-1">{item}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                </article>
              );
            })}
          </div>
        )}
      </Modal>
      {lightbox && <ChangelogLightbox media={lightbox} onClose={() => setLightbox(null)} />}
    </>
  );
}
