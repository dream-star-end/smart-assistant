/**
 * Manus 2.0 / Codex 风格单文件精读顶栏与移动端紧凑微条（OCV5-820 / OCV5-834 / OCV5-992）：
 *   - 桌面端单层清爽精读顶栏（`desktopUnified`）：收敛冗余 TurnBar 与 FileHero 头部，把「← 文件列表 (N)」、
 *     文件徽标与名称、上下文件切换、预览/源码/改动切换与下载收拢进单层 ~52px 顶栏，释放 80–100px 阅读空间；
 *   - 移动端紧凑态：保持 2-Bar 极轻微条（「← 文件列表 (N)」或「‹ 第 X/Y 轮 ›」+ 文件名 + 视图切换）；
 *   - 单轮单产物紧凑态：不渲染，直接全出血进入预览正文。
 */
import { ArrowLeft, ChevronLeft, ChevronRight, Code2, Eye, FileDiff } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "../../lib/utils";
import { SegmentedControl } from "../ui";
import type { HeroRef, TurnOutputs } from "./workbench";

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
          <div
            className="oc-surface-recessed ml-auto flex shrink-0 items-center gap-0.5 rounded-md p-0.5"
            role="group"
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
          </div>
        )
      )}

      {trailingAction}
    </div>
  );
}
