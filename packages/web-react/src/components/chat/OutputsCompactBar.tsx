import {
  ArrowLeft,
  ChevronLeft,
  ChevronRight,
  Code2,
  Eye,
  FileDiff,
  ExternalLink,
  Globe,
  ImageIcon,
  MonitorPlay,
} from "lucide-react";
import { type ReactNode, useState } from "react";
import { cn } from "../../lib/utils";
import { SegmentedControl, Spinner } from "../ui";
import {
  type HeroRef,
  type TurnOutputs,
  type DeliverableCategory,
  type OutputKind,
  type OutputMedia,
  classifyDeliverable,
  displayDir,
  extOf,
  formatDuration,
  summarizeDeliverableCategories,
  turnSummary,
  turnTotalLineCounts,
} from "./workbench";
import { useSignedSrc } from "../../hooks/useSignedMedia";
import { LineCounts } from "./paneParts";
import type { WorkTurn } from "./workTurns";
/**
 * Manus 2.0 / Codex 风格单文件精读顶栏与移动端紧凑微条（OCV5-820 / OCV5-834 / OCV5-992）：
 *   - 桌面端单层清爽精读顶栏（`desktopUnified`）：收敛冗余 TurnBar 与 FileHero 头部，把「← 文件列表 (N)」、
 *     文件徽标与名称、上下文件切换、预览/源码/改动切换与下载收拢进单层 ~52px 顶栏，释放 80–100px 阅读空间；
 *   - 移动端紧凑态：保持 2-Bar 极轻微条（「← 文件列表 (N)」或「‹ 第 X/Y 轮 ›」+ 文件名 + 视图切换）；
 *   - 单轮单产物紧凑态：不渲染，直接全出血进入预览正文。
 */

export type CompactHeroView = "preview" | "source" | "changes";

function listDeliverables(outputs: TurnOutputs): HeroRef[] {
  return [
    ...outputs.files.map((f): HeroRef => ({ type: "file", path: f.path })),
    ...outputs.media.map((m): HeroRef => ({ type: "media", src: m.src })),
  ];
}

function activeDeliverableIndex(items: readonly HeroRef[], hero: HeroRef | null): number {
  if (!hero) return -1;
  return items.findIndex((item) =>
    item.type === "file" && hero.type === "file"
      ? item.path === hero.path
      : item.type === "media" && hero.type === "media" && item.src === hero.src,
  );
}

export function OutputsCompactBar({
  turnIndex,
  turnTotal,
  onPrevTurn,
  onNextTurn,
  outputs,
  hero,
  heroName,
  heroTitle,
  onPick,
  onBackToList,
  backLabel = "文件列表",
  showFileName = true,
  desktopUnified = false,
  leadingBadge,
  metaAddon,
  trailingAction,
  view,
  viewOptions,
  onChangeView,
}: {
  turnIndex: number;
  turnTotal: number;
  onPrevTurn: () => void;
  onNextTurn: () => void;
  outputs: TurnOutputs;
  hero: HeroRef | null;
  heroName?: string;
  heroTitle?: string;
  onPick: (ref: HeroRef) => void;
  /** 多产物精读态返回「文件目录总览」的回调。 */
  onBackToList?: () => void;
  /** 返回按钮文案（默认「文件列表」，全任务汇总模式下为「全部产出」）。 */
  backLabel?: string;
  /** 是否在本条中渲染当前文件名（桌面端 FileHero 自带文件名头部时可关闭，避免重复）。 */
  showFileName?: boolean;
  /** 桌面端单层清爽顶栏模式：收拢返回列表、文件名、切换上下文件、视图切换与下载于单行。 */
  desktopUnified?: boolean;
  /** 可选文件类型徽标（如 ExtTile）。 */
  leadingBadge?: ReactNode;
  /** 可选文件旁轻量附加信息（如改动行数 / 所属轮次）。 */
  metaAddon?: ReactNode;
  /** 可选右侧快捷动作（如下载按钮）。 */
  trailingAction?: ReactNode;
  view?: CompactHeroView;
  viewOptions?: readonly { value: CompactHeroView; label: string }[];
  onChangeView?: (v: CompactHeroView) => void;
}) {
  const deliverables = listDeliverables(outputs);
  const deliverableCount = deliverables.length;
  const multiTurn = turnTotal > 1;
  const multiOutput = deliverableCount > 1;
  const showBack = Boolean(onBackToList && (multiOutput || desktopUnified));

  if (!showBack && !multiTurn) return null;

  const curIdx = activeDeliverableIndex(deliverables, hero);
  const canPrevFile = showBack && curIdx > 0;
  const canNextFile = showBack && curIdx >= 0 && curIdx < deliverableCount - 1;

  return (
    <div
      className={cn(
        "flex shrink-0 items-center border-b border-border bg-surface text-caption text-muted",
        desktopUnified
          ? "min-h-13 gap-2 px-3.5 py-2"
          : "min-h-11 flex-wrap gap-x-1.5 gap-y-1.5 px-3 py-1.5",
      )}
      data-testid="outputs-compact-strip"
      data-desktop-unified={desktopUnified ? "true" : undefined}
    >
      {showBack ? (
        <button
          type="button"
          onClick={onBackToList}
          aria-label="返回文件列表"
          data-testid="outputs-back-to-list"
          className="oc-btn-tactile inline-flex min-h-7 shrink-0 items-center gap-1 rounded-lg px-2 py-1 text-caption font-medium text-muted outline-none transition-colors hover:bg-hover hover:text-fg focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
        >
          <ArrowLeft size={13} strokeWidth={1.65} aria-hidden />
          <span>{backLabel}</span>
          <span className="tabular-nums text-faint">({deliverableCount})</span>
        </button>
      ) : multiTurn ? (
        <div className="oc-surface-recessed flex shrink-0 items-center gap-0.5 rounded-md p-0.5">
          <button
            type="button"
            aria-label="上一轮"
            disabled={turnIndex <= 0}
            onClick={onPrevTurn}
            className="oc-btn-tactile inline-flex size-5 items-center justify-center rounded-xs text-muted outline-none hover:bg-surface hover:text-fg focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-30 [@media(hover:none)]:size-11"
          >
            <ChevronLeft size={12} strokeWidth={1.65} />
          </button>
          <span className="px-1.5 font-medium tabular-nums text-fg" data-testid="outputs-turn-counter">
            第 {turnIndex + 1}/{turnTotal} 轮
          </span>
          <button
            type="button"
            aria-label="下一轮"
            disabled={turnIndex >= turnTotal - 1}
            onClick={onNextTurn}
            className="oc-btn-tactile inline-flex size-5 items-center justify-center rounded-xs text-muted outline-none hover:bg-surface hover:text-fg focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-30 [@media(hover:none)]:size-11"
          >
            <ChevronRight size={12} strokeWidth={1.65} />
          </button>
        </div>
      ) : null}

      {desktopUnified && showBack && <span aria-hidden className="h-4 w-px shrink-0 bg-border" />}

      {showFileName ? (
        <div
          className={cn(
            "flex flex-1 items-center gap-2",
            desktopUnified ? "min-w-0" : "min-w-[7.5rem]",
          )}
        >
          {leadingBadge}
          <span
            className={cn(
              "min-w-0 truncate text-fg",
              desktopUnified ? "text-body font-semibold" : "px-1 text-meta font-medium",
            )}
            data-testid="outputs-hero-name"
            title={heroTitle ?? heroName}
          >
            {heroName ?? ""}
          </span>
          {metaAddon}
        </div>
      ) : (
        <span className="min-w-0 flex-1" />
      )}

      {showBack && curIdx >= 0 && deliverableCount > 1 && (
        <div className="oc-surface-recessed flex shrink-0 items-center gap-0.5 rounded-md p-0.5">
          <button
            type="button"
            aria-label="上一份文件"
            title="上一份文件"
            disabled={!canPrevFile}
            onClick={() => {
              const target = deliverables[curIdx - 1];
              if (target) onPick(target);
            }}
            className="oc-btn-tactile inline-flex size-6 items-center justify-center rounded-xs text-muted outline-none hover:bg-surface hover:text-fg focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-30 [@media(hover:none)]:size-11"
          >
            <ChevronLeft size={13} strokeWidth={1.65} />
          </button>
          <button
            type="button"
            aria-label="下一份文件"
            title="下一份文件"
            disabled={!canNextFile}
            onClick={() => {
              const target = deliverables[curIdx + 1];
              if (target) onPick(target);
            }}
            className="oc-btn-tactile inline-flex size-6 items-center justify-center rounded-xs text-muted outline-none hover:bg-surface hover:text-fg focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-30 [@media(hover:none)]:size-11"
          >
            <ChevronRight size={13} strokeWidth={1.65} />
          </button>
        </div>
      )}

      {viewOptions && viewOptions.length > 1 && view && onChangeView && (
        desktopUnified ? (
          <SegmentedControl
            size="sm"
            value={view}
            onValueChange={(v) => onChangeView(v)}
            options={[...viewOptions]}
            aria-label="查看方式"
          />
        ) : (
          <fieldset
            className="oc-surface-recessed ml-auto flex shrink-0 items-center gap-0.5 rounded-md p-0.5"
            aria-label="查看方式"
          >
            {viewOptions.map((opt) => {
              const active = opt.value === view;
              const Icon = opt.value === "preview" ? Eye : opt.value === "source" ? Code2 : FileDiff;
              return (
                <button
                  key={opt.value}
                  type="button"
                  aria-label={opt.label}
                  aria-pressed={active}
                  title={opt.label}
                  onClick={() => onChangeView(opt.value)}
                  className={cn(
                    "oc-btn-tactile inline-flex size-6 items-center justify-center rounded-xs outline-none transition-[background-color,border-color,color,opacity] focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:size-11",
                    active ? "oc-segmented-thumb text-accent" : "text-muted hover:text-fg",
                  )}
                >
                  <Icon size={13} strokeWidth={1.65} aria-hidden />
                </button>
              );
            })}
          </fieldset>
        )
      )}

      {trailingAction}
    </div>
  );
}

/** 参考来源默认只列前几条,其余收在「显示全部」里:一次搜索常带回十来条,全列会把面板拉得很长。 */
const SOURCES_PREVIEW = 5;

const sectionLabel = "mb-2 flex items-center gap-1.5 text-caption font-medium text-faint";
const quietRow =
  "group flex w-full min-w-0 items-center gap-3 rounded-lg px-2.5 py-2 text-left outline-none transition-colors hover:bg-hover/80 focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11";

export function ExtTile({ path, kind, className }: { path: string; kind: OutputKind; className?: string }) {
  const ext = extOf(path).slice(0, 4).toUpperCase() || "FILE";
  const badgeTone =
    kind === "html"
      ? "oc-icon-badge-accent"
      : kind === "markdown"
        ? "oc-icon-badge-info"
        : ext === "CSV" || ext === "TSV" || ext === "XLSX"
          ? "oc-icon-badge-success"
          : ext === "PDF"
            ? "oc-icon-badge-warning"
            : "oc-icon-badge";
  return (
    <span
      aria-hidden
      className={cn(
        "flex size-7 shrink-0 items-center justify-center rounded-md font-mono text-micro font-semibold tracking-tight",
        badgeTone,
        className,
      )}
    >
      {ext}
    </span>
  );
}

/** 本轮标题 + 翻轮 + 一行摘要(浏览器视图也用)。`condensed` 用于桌面端单文件精读态收敛高度。 */
export function TurnBar({
  turn,
  index,
  total,
  running,
  fileCount,
  condensed = false,
  onPrev,
  onNext,
}: {
  turn: WorkTurn;
  index: number;
  total: number;
  running: boolean;
  fileCount: number;
  condensed?: boolean;
  onPrev: () => void;
  onNext: () => void;
}) {
  const s = turnSummary(turn, running);
  const parts: ReactNode[] = [];
  if (s.durationMs !== null && !running) parts.push(`用时 ${formatDuration(s.durationMs)}`);
  if (s.steps > 0) parts.push(`${s.steps} 步${s.failedSteps > 0 ? `（${s.failedSteps} 步失败）` : ""}`);
  if (fileCount > 0) parts.push(`${fileCount} 个文件`);

  const turnSwitcher = (
    <div className="oc-surface-recessed inline-flex shrink-0 items-center gap-0.5 rounded-full p-0.5">
      <button
        type="button"
        aria-label="上一轮"
        disabled={index <= 0}
        onClick={onPrev}
        className="oc-btn-tactile inline-flex size-5 items-center justify-center rounded-full outline-none transition-colors hover:bg-surface hover:text-fg focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-30 [@media(hover:none)]:size-11"
      >
        <ChevronLeft size={13} strokeWidth={1.65} />
      </button>
      <span className="px-1.5 font-medium tabular-nums text-muted" data-testid="outputs-turn-counter">
        第 {index + 1} / {total} 轮
      </span>
      <button
        type="button"
        aria-label="下一轮"
        disabled={index >= total - 1}
        onClick={onNext}
        className="oc-btn-tactile inline-flex size-5 items-center justify-center rounded-full outline-none transition-colors hover:bg-surface hover:text-fg focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-30 [@media(hover:none)]:size-11"
      >
        <ChevronRight size={13} strokeWidth={1.65} />
      </button>
    </div>
  );

  const statusBadge =
    s.status === "running" ? (
      <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-border bg-surface px-2.5 py-0.5 font-medium text-muted">
        <span className="oc-manus-orb" aria-hidden="true" />
        进行中
      </span>
    ) : s.status === "error" ? (
      <span className="oc-badge-craft shrink-0 rounded-full px-2.5 py-0.5 font-medium text-danger">出错</span>
    ) : null;

  if (condensed) {
    return (
      <div
        className="flex min-h-10 shrink-0 items-center gap-2 border-b border-border/80 bg-bg/40 px-4 py-1.5 text-caption text-faint"
        data-testid="outputs-turn"
        data-condensed="true"
      >
        {turnSwitcher}
        <h3 className="min-w-0 flex-1 truncate text-meta font-medium text-fg" title={turn.title}>
          {turn.title}
        </h3>
        {parts.length > 0 && (
          <p className="hidden shrink-0 items-center gap-x-1.5 text-caption text-faint sm:flex" data-testid="outputs-summary">
            {parts.map((p, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: 摘要片段按位置
              <span key={i} className="inline-flex items-center gap-1.5 whitespace-nowrap">
                {i > 0 && <span aria-hidden>·</span>}
                {p}
              </span>
            ))}
          </p>
        )}
        {statusBadge}
      </div>
    );
  }

  return (
    <div className="border-b border-border bg-surface px-4 pt-3 pb-2.5" data-testid="outputs-turn">
      <div className="mb-1.5 flex items-center gap-1.5 text-caption text-faint">
        {turnSwitcher}
        <span className="flex-1" />
        {statusBadge}
      </div>
      <h3 className="line-clamp-2 text-body font-semibold leading-snug tracking-tight text-fg" title={turn.title}>
        {turn.title}
      </h3>
      <p className="mt-1 flex flex-wrap items-center gap-x-1.5 text-caption text-faint" data-testid="outputs-summary">
        {parts.map((p, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: 摘要片段按位置
          <span key={i} className="inline-flex items-center gap-1.5">
            {i > 0 && <span aria-hidden>·</span>}
            {p}
          </span>
        ))}
      </p>
    </div>
  );
}

function Thumb({ media, active, onPick }: { media: OutputMedia; active: boolean; onPick: () => void }) {
  const { url, onError } = useSignedSrc(media.kind === "image" ? media.src : null);
  return (
    <button
      type="button"
      onClick={onPick}
      aria-label={`查看 ${media.name}`}
      aria-pressed={active}
      data-testid="outputs-media"
      className={cn(
        "relative aspect-square overflow-hidden rounded-xl border bg-surface outline-none transition-[border-color,box-shadow] focus-visible:ring-2 focus-visible:ring-ring",
        active ? "border-accent ring-2 ring-accent/25" : "border-border hover:border-border-strong",
      )}
    >
      {url ? (
        <img src={url} alt="" onError={onError} className="size-full object-cover" loading="lazy" />
      ) : (
        <span className="flex size-full items-center justify-center text-faint">
          <ImageIcon size={16} />
        </span>
      )}
    </button>
  );
}

function Section({
  icon: Icon,
  title,
  count,
  children,
  testId,
  flush = false,
}: {
  icon: typeof Globe;
  title: string;
  count: number;
  children: ReactNode;
  testId: string;
  flush?: boolean;
}) {
  return (
    <section data-testid={testId} className={cn(!flush && "px-4")}>
      <h4 className={cn(sectionLabel, flush && "px-4")}>
        <Icon size={12} aria-hidden />
        {title}
        <span className="tabular-nums font-normal">{count}</span>
      </h4>
      {children}
    </section>
  );
}

function DeliverableSummaryStrip({
  outputs,
  activeCategory,
  onSelectCategory,
}: {
  outputs: TurnOutputs;
  activeCategory: DeliverableCategory | "all";
  onSelectCategory: (cat: DeliverableCategory | "all") => void;
}) {
  const counts = summarizeDeliverableCategories(outputs.files, outputs.media.length);
  const total = outputs.files.length + outputs.media.length;
  // 只有至少 2 种不同类型的交付物时才展示筛选条，避免单文件出现「全部 1 / 文件 1」冗余噪音。
  if (total === 0 || counts.length < 2) return null;

  return (
    <div
      className="flex flex-nowrap items-center gap-1 overflow-x-auto border-b border-border/60 px-4 py-2 [scrollbar-width:none]"
      data-testid="outputs-summary-strip"
    >
      <fieldset aria-label="交付物按类型汇总与筛选" className="oc-surface-recessed inline-flex items-center gap-0.5 rounded-lg p-0.5">
        <button
          type="button"
          aria-pressed={activeCategory === "all"}
          data-testid="outputs-filter-all"
          onClick={() => onSelectCategory("all")}
          className={cn(
            "oc-btn-tactile inline-flex h-7 shrink-0 items-center gap-1 rounded-sm px-2.5 text-caption font-medium whitespace-nowrap outline-none transition-[background-color,border-color,color,opacity] focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11",
            activeCategory === "all"
              ? "oc-segmented-thumb text-accent"
              : "text-muted hover:text-fg",
          )}
        >
          全部
          <span className="tabular-nums opacity-80">{total}</span>
        </button>
        {counts.map((c) => {
          const active = activeCategory === c.category;
          return (
            <button
              key={c.category}
              type="button"
              aria-pressed={active}
              data-testid={`outputs-filter-${c.category}`}
              onClick={() => onSelectCategory(active ? "all" : c.category)}
              className={cn(
                "oc-btn-tactile inline-flex h-7 shrink-0 items-center gap-1 rounded-sm px-2.5 text-caption font-medium whitespace-nowrap outline-none transition-[background-color,border-color,color,opacity] focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11",
                active
                  ? "oc-segmented-thumb text-accent"
                  : "text-muted hover:text-fg",
              )}
            >
              {c.label}
              <span className="tabular-nums opacity-80">{c.count}</span>
            </button>
          );
        })}
      </fieldset>
    </div>
  );
}

/** Codex 风格清爽文件目录总览：顶行汇总 `文件与产出 · N 项`（或 `全部产出 · N 项`）+ `+add −del`，发丝分隔文件行 + 媒体/链接/来源。 */
export function DirectoryOverview({
  outputs,
  hero,
  activeCategory,
  compact,
  turnIndex,
  turnTotal,
  headerTitle = "文件与产出",
  fileTurnIndex,
  onPrevTurn,
  onNextTurn,
  onSelectCategory,
  onPick,
  includeFilesAndMedia = true,
}: {
  outputs: TurnOutputs;
  hero: HeroRef | null;
  activeCategory: DeliverableCategory | "all";
  compact: boolean;
  turnIndex: number;
  turnTotal: number;
  headerTitle?: string;
  /** 跨轮汇总模式：记录每个文件最近一次更新所在轮次下标（0-based）。 */
  fileTurnIndex?: ReadonlyMap<string, number>;
  onPrevTurn: () => void;
  onNextTurn: () => void;
  onSelectCategory: (cat: DeliverableCategory | "all") => void;
  onPick: (ref: HeroRef) => void;
  includeFilesAndMedia?: boolean;
}) {
  const { files, media, links, sources } = outputs;
  const [allSources, setAllSources] = useState(false);
  const shownSources = allSources ? sources : sources.slice(0, SOURCES_PREVIEW);
  const deliverableTotal = files.length + media.length;
  const totals = turnTotalLineCounts(files);

  const filteredFiles =
    activeCategory === "all"
      ? files
      : activeCategory === "media"
        ? []
        : files.filter((f) => classifyDeliverable(f.path).category === activeCategory);
  const showMedia = activeCategory === "all" || activeCategory === "media";

  return (
    <div className="flex flex-1 flex-col" data-testid={includeFilesAndMedia ? "outputs-directory" : undefined}>
      {includeFilesAndMedia && deliverableTotal > 0 && (
        <>
          <div
            className="flex min-h-10 shrink-0 items-center gap-2 border-b border-border/60 bg-bg/35 px-4 py-2 text-caption"
            data-testid="outputs-directory-header"
          >
            <span className="font-medium text-fg">
              {headerTitle} · <span className="tabular-nums">{deliverableTotal}</span> 项
            </span>
            {totals.hasCounts && (
              <LineCounts added={totals.added} removed={totals.removed} />
            )}
            <span className="flex-1" />
            {compact && turnTotal > 1 && !fileTurnIndex && (
              <div className="oc-surface-recessed inline-flex shrink-0 items-center gap-0.5 rounded-md p-0.5">
                <button
                  type="button"
                  aria-label="上一轮"
                  disabled={turnIndex <= 0}
                  onClick={onPrevTurn}
                  className="oc-btn-tactile inline-flex size-5 items-center justify-center rounded-xs text-muted outline-none hover:bg-surface hover:text-fg focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-30 [@media(hover:none)]:size-11"
                >
                  <ChevronLeft size={12} />
                </button>
                <span className="px-1.5 font-medium tabular-nums text-fg" data-testid="outputs-turn-counter">
                  第 {turnIndex + 1}/{turnTotal} 轮
                </span>
                <button
                  type="button"
                  aria-label="下一轮"
                  disabled={turnIndex >= turnTotal - 1}
                  onClick={onNextTurn}
                  className="oc-btn-tactile inline-flex size-5 items-center justify-center rounded-xs text-muted outline-none hover:bg-surface hover:text-fg focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-30 [@media(hover:none)]:size-11"
                >
                  <ChevronRight size={12} />
                </button>
              </div>
            )}
          </div>
          <DeliverableSummaryStrip
            outputs={outputs}
            activeCategory={activeCategory}
            onSelectCategory={onSelectCategory}
          />
        </>
      )}

      <div className="space-y-5 pb-6">
        {includeFilesAndMedia && filteredFiles.length > 0 && (
          <section data-testid="outputs-files" className="px-4 pt-3">
            <ul className="divide-y divide-border/60 overflow-hidden rounded-2xl border border-border bg-surface">
              {filteredFiles.map((f) => {
                const active = hero?.type === "file" && hero.path === f.path;
                const meta = classifyDeliverable(f.path);
                const dir = displayDir(f.path);
                const fromTurn = fileTurnIndex?.get(f.path);
                const subline = [
                  dir,
                  f.change ? `${f.change.entries.length} 次改动` : meta.label,
                  fromTurn !== undefined ? `第 ${fromTurn + 1} 轮` : "",
                ]
                  .filter(Boolean)
                  .join(" · ");
                return (
                  <li key={f.path}>
                    <button
                      type="button"
                      data-testid="outputs-file"
                      aria-current={active ? "true" : undefined}
                      className={cn(
                        "wb-dir-row group",
                        active && "bg-accent-soft/50",
                      )}
                      onClick={() => onPick({ type: "file", path: f.path })}
                      title={f.path}
                    >
                      <ExtTile path={f.path} kind={f.kind} />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-body font-medium text-fg">{f.name}</span>
                        <span className="block truncate text-caption text-faint">{subline}</span>
                      </span>
                      <span className="flex shrink-0 items-center gap-2 text-caption">
                        {f.change?.running && <Spinner size={12} className="text-accent" />}
                        {f.change?.hasError && <span className="font-medium text-danger">有失败</span>}
                        {f.change && (f.change.hasCounts !== false || f.change.hasError) ? (
                          <LineCounts added={f.change.added} removed={f.change.removed} />
                        ) : (
                          <span className="wb-type-pill">{meta.shortBadge}</span>
                        )}
                        <span className="hidden rounded-lg border border-border bg-surface px-2 py-0.5 text-caption font-medium text-muted transition-colors group-hover:border-border-strong group-hover:text-fg sm:inline-flex">
                          查看
                        </span>
                        <ChevronRight
                          size={14}
                          strokeWidth={1.65}
                          aria-hidden
                          className="text-faint transition-transform group-hover:translate-x-0.5 group-hover:text-muted sm:hidden"
                        />
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </section>
        )}

        {includeFilesAndMedia && showMedia && media.length > 0 && (
          <div className="pt-3">
            <Section icon={ImageIcon} title="图片与媒体" count={media.length} testId="outputs-media-grid">
              <div className="grid grid-cols-3 gap-2">
                {media.map((m) => (
                  <Thumb
                    key={m.src}
                    media={m}
                    active={hero?.type === "media" && hero.src === m.src}
                    onPick={() => onPick({ type: "media", src: m.src })}
                  />
                ))}
              </div>
            </Section>
          </div>
        )}

        {links.length > 0 && (
          <div className="pt-3">
            <Section icon={MonitorPlay} title="本机预览" count={links.length} testId="outputs-links">
              <ul className="divide-y divide-border/60 overflow-hidden rounded-2xl border border-border bg-surface">
                {links.map((l) => (
                  <li key={l.url}>
                    {/* 普通链接:App 的全局点击监听会把容器回环地址交给「容器预览」打开。 */}
                    <a
                      href={l.url}
                      className="group flex w-full min-w-0 items-center gap-3 px-3.5 py-2.5 text-left outline-none transition-colors hover:bg-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring [@media(hover:none)]:min-h-11"
                      data-testid="outputs-link"
                    >
                      <span className="oc-icon-badge-accent flex size-7 shrink-0 items-center justify-center rounded-lg">
                        <MonitorPlay size={14} strokeWidth={1.65} />
                      </span>
                      <span className="min-w-0 flex-1 truncate font-mono text-meta font-medium text-fg">{l.label}</span>
                      <span className="shrink-0 rounded-lg bg-primary px-2.5 py-1 text-caption font-medium text-primary-fg transition-opacity group-hover:opacity-90">
                        打开预览
                      </span>
                    </a>
                  </li>
                ))}
              </ul>
            </Section>
          </div>
        )}

        {sources.length > 0 && (
          <div className="pt-3">
            <Section icon={Globe} title="参考来源" count={sources.length} testId="outputs-sources">
              <ul className="divide-y divide-border/60 overflow-hidden rounded-2xl border border-border bg-surface p-1">
                {shownSources.map((s) => (
                  <li key={s.url} data-container-preview-ignore="">
                    <a href={s.url} target="_blank" rel="noopener noreferrer" className={quietRow} data-testid="outputs-source" title={s.url}>
                      <span
                        aria-hidden
                        className="oc-icon-badge flex size-6 shrink-0 items-center justify-center rounded-full text-caption font-semibold uppercase text-muted"
                      >
                        {s.domain.slice(0, 1)}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-body font-medium text-fg">{s.title}</span>
                        <span className="block truncate text-caption text-faint">{s.domain}</span>
                      </span>
                      <ExternalLink size={13} className="shrink-0 text-faint opacity-0 transition-opacity group-hover:opacity-100" aria-hidden />
                    </a>
                  </li>
                ))}
              </ul>
              {sources.length > SOURCES_PREVIEW && (
                <button
                  type="button"
                  onClick={() => setAllSources((v) => !v)}
                  aria-expanded={allSources}
                  data-testid="outputs-sources-more"
                  className="oc-btn-tactile mt-2 rounded-full px-2.5 py-1 text-meta font-medium text-muted outline-none hover:bg-hover hover:text-fg focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11 [@media(hover:none)]:px-3.5"
                >
                  {allSources ? "收起" : `显示全部 ${sources.length} 条`}
                </button>
              )}
            </Section>
          </div>
        )}
      </div>
    </div>
  );
}
