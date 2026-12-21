export { TurnBar } from "./OutputsCompactBar";
/**
 * 详情面板「产出」页(OCV5-372 / OCV5-834):
 * 参考 OpenAI Codex 重构为「清晰文件目录总览 ↔ 单文件精读 / Diff」两级体验：
 *   - 多产物轮次默认展示清爽的 Codex 文件清单总览（顶部汇总 `文件与产出 · N 项` + 总 `+add −del`），
 *     点击列表项平滑进入全出血精读 / Diff 预览，顶栏展示 `← 文件列表 (N)` + 文件名 + `‹ ›`；
 *   - 单产物轮次直接进入精读视图（零多点一次），移动端保持 2-Bar 全出血沉浸阅读；
 *   - 文件读取失败时展示优雅的人话提示（「重试读取」+「返回文件列表」），并自动隐藏底部「批注修改」。
 */
import { FileText, Inbox, MessageSquarePlus } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useViewportClass } from "../../hooks/useMdViewport";
import type { ChatMessage } from "../../lib/chat/model";
import { cn } from "../../lib/utils";
import { LazyBoundary } from "../ChunkErrorBoundary";
import { createRetryableLazy } from "../ui/retryableLazy";
import type { ToolLike } from "../../lib/chat/tool/format";
import { SegmentedControl, Skeleton, Spinner } from "../ui";
import type { TargetOutputRequest } from "../../lib/chat/inspectorState";
import type { FilePreviewStatus } from "./OutputPreview";
import { DownloadButton, QuickAnnotateDrawer, WorkbenchEvidenceCard } from "./OutputsAuxParts";
import { type CompactHeroView, OutputsCompactBar, DirectoryOverview, ExtTile, TurnBar } from "./OutputsCompactBar";
import { CopyIconButton, FileChangeEntryView, LineCounts } from "./paneParts";
import { FileOverflowMenu, WorkbenchBottomBar, useWorkbenchSheet } from "./WorkbenchBottomBar";
import {
  type DeliverableCategory,
  type HeroRef,
  type OutputFile,
  type OutputMedia,
  type TurnOutputs,
  baseName,
  classifyDeliverable,
  collectTurnOutputs,
  displayDir,
  extOf,
  fileSnapshot,
  fileTouchFingerprint,
  matchesOutputPath,
  outputKindOf,
  pickHero,
} from "./workbench";
import type { WorkTurn } from "./workTurns";
import "../ui/workbenchPreview.css";

const FilePreview = createRetryableLazy(() => import("./OutputPreview").then((m) => ({ default: m.FilePreview })));
const MediaPreview = createRetryableLazy(() => import("./OutputPreview").then((m) => ({ default: m.MediaPreview })));

type HeroView = "preview" | "source" | "changes";

function PreviewFallback() {
  return (
    <div className="space-y-2 px-5 py-5">
      <Skeleton className="h-3 w-2/3" />
      <Skeleton className="h-3 w-5/6" />
    </div>
  );
}

function computeHeroMeta(
  file: OutputFile,
  messages: readonly ChatMessage[],
  turnEnd: ChatMessage | undefined,
) {
  const replayed = fileSnapshot(messages, file.path, turnEnd);
  const meta = classifyDeliverable(file.path, replayed);
  const richPreview =
    meta.format === "csv" ||
    meta.format === "tsv" ||
    meta.format === "markdown" ||
    meta.format === "markdown-slides" ||
    meta.format === "pdf" ||
    meta.isBinaryOffice;
  const previewable = file.kind === "html" || richPreview;
  const textual = file.kind !== "file";
  const change = file.change;
  const options: { value: HeroView; label: string }[] = [
    ...(previewable ? [{ value: "preview" as const, label: "预览" }] : []),
    ...(textual ? [{ value: "source" as const, label: previewable ? "源码" : "内容" }] : []),
    ...(change ? [{ value: "changes" as const, label: `改动 ${change.entries.length}` }] : []),
  ];
  return { replayed, meta, richPreview, textual, change, options };
}

/** 主卡片:文件。移动端紧凑态全出血单滚动直出正文，桌面端统一精读顶栏模式下自动省略重复头部。 */
function FileHero({
  file,
  messages,
  turnEnd,
  compact = false,
  singleFileDesktop = false,
  hideHeader = false,
  hideDownloadInFooter = false,
  controlledView,
  onControlledViewChange,
  onPreviewStatusChange,
  showCompactViewInBar = false,
  onBackToList,
  onOpenStep,
  onAnnotateToComposer,
}: {
  file: OutputFile;
  messages: readonly ChatMessage[];
  turnEnd: ChatMessage | undefined;
  compact?: boolean;
  /** 桌面端单文件直达模式：头部附带文件改动摘要标识，免于下方重复列单文件卡片。 */
  singleFileDesktop?: boolean;
  /** 桌面端已由 OutputsCompactBar 合并承载单层顶栏时隐藏重复内部 header。 */
  hideHeader?: boolean;
  /** 下载按钮已上提到统一顶栏时，底栏不再重复渲染。 */
  hideDownloadInFooter?: boolean;
  controlledView?: HeroView | null;
  onControlledViewChange?: (v: HeroView) => void;
  onPreviewStatusChange?: (status: FilePreviewStatus) => void;
  showCompactViewInBar?: boolean;
  onBackToList?: () => void;
  onOpenStep: (message: ToolLike) => void;
  onAnnotateToComposer?: (draft: string) => void;
}) {
  // 不按 messages 引用记忆:流式期间消息就地增长,数组引用不变(同 collectPaneSteps,每次渲染重算)。
  const { replayed, meta, richPreview, textual, change, options } = computeHeroMeta(file, messages, turnEnd);
  const [chosen, setChosen] = useState<HeroView | null>(null);
  const [quickAnnotateOpen, setQuickAnnotateOpen] = useState(false);
  const [previewStatus, setPreviewStatus] = useState<FilePreviewStatus>(() =>
    replayed !== null ? "ready" : "loading",
  );
  const onPreviewStatusChangeRef = useRef(onPreviewStatusChange);
  onPreviewStatusChangeRef.current = onPreviewStatusChange;
  useEffect(() => {
    onPreviewStatusChangeRef.current?.(previewStatus);
  }, [previewStatus]);
  const activeChosen = controlledView !== undefined ? controlledView : chosen;
  const setView = onControlledViewChange ?? setChosen;
  const view: HeroView =
    activeChosen && options.some((o) => o.value === activeChosen) ? activeChosen : (options[0]?.value ?? "changes");
  const usesRichBar = view === "preview" && richPreview;
  const isPreviewError = view !== "changes" && previewStatus === "error";
  const canAnnotate = !isPreviewError;
  const dir = displayDir(file.path);

  useEffect(() => {
    if (isPreviewError && quickAnnotateOpen) {
      setQuickAnnotateOpen(false);
    }
  }, [isPreviewError, quickAnnotateOpen]);

  const body = (
    <div
      className={cn(
        "[overflow-wrap:anywhere]",
        compact ? "flex min-h-0 flex-1 flex-col" : "min-h-24 overflow-x-auto",
      )}
      data-testid="outputs-hero-body"
    >
      {view === "changes" && change ? (
        <div className="space-y-5 px-4 py-3">
          {change.entries.map((entry, i) => (
            <FileChangeEntryView key={`${entry.message.id}:${i}`} entry={entry} n={i + 1} onOpenStep={onOpenStep} />
          ))}
        </div>
      ) : textual || richPreview ? (
        <LazyBoundary fallback={<PreviewFallback />}>
          <FilePreview
            path={file.path}
            name={file.name}
            kind={file.kind}
            replayed={replayed}
            refreshKey={fileTouchFingerprint(messages, file.path)}
            view={view === "preview" ? "preview" : "source"}
            onAnnotateToComposer={onAnnotateToComposer}
            onBackToList={onBackToList}
            onStatusChange={setPreviewStatus}
          />
        </LazyBoundary>
      ) : (
        <div className="px-5 py-8 text-center text-meta text-muted">这类文件不在面板里预览，可以下载查看。</div>
      )}
    </div>
  );

  if (compact) {
    const showCompactDock =
      !usesRichBar && (!isPreviewError || (showCompactViewInBar && options.length > 1));
    return (
      <article
        className="flex min-h-0 flex-1 flex-col bg-surface"
        data-testid="outputs-hero"
        data-compact="true"
        aria-label={`${meta.label} ${file.name}`}
      >
        {body}
        {showCompactDock && (
          <div className="wb-bottom-dock">
            {quickAnnotateOpen && canAnnotate && (
              <QuickAnnotateDrawer
                filePath={file.path}
                fileName={file.name}
                category={meta.category}
                onAnnotateToComposer={onAnnotateToComposer}
                onClose={() => setQuickAnnotateOpen(false)}
              />
            )}
            <WorkbenchBottomBar
              leading={
                showCompactViewInBar && options.length > 1 ? (
                  <div className="flex items-center gap-0.5" role="group" aria-label="查看方式">
                    {options.map((opt) => (
                      <button
                        key={opt.value}
                        type="button"
                        aria-pressed={opt.value === view}
                        onClick={() => setView(opt.value)}
                        className={cn(
                          "h-7 rounded-md px-2 text-caption font-medium transition-colors [@media(hover:none)]:min-h-11 [@media(hover:none)]:px-3",
                          opt.value === view ? "bg-accent-soft text-accent" : "text-muted hover:bg-hover hover:text-fg",
                        )}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                ) : undefined
              }
              trailing={!isPreviewError ? <FileOverflowMenu path={file.path} name={file.name} /> : undefined}
              annotate={
                canAnnotate
                  ? {
                      label: "批注修改",
                      active: quickAnnotateOpen,
                      testId: "hero-quick-annotate",
                      onClick: () => setQuickAnnotateOpen((v) => !v),
                    }
                  : undefined
              }
            />
          </div>
        )}
      </article>
    );
  }

  return (
    <article
      className="flex min-h-0 flex-1 flex-col bg-surface"
      data-testid="outputs-hero"
      aria-label={`${meta.label} ${file.name}`}
    >
      {!hideHeader && (
        <header
          className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-border/70 px-4 py-2.5"
          data-testid={singleFileDesktop ? "outputs-file" : undefined}
        >
          <ExtTile path={file.path} kind={file.kind} />
          <div className="min-w-32 flex-1" title={file.path}>
            <div className="flex items-center gap-2">
              <span className="truncate text-body font-semibold text-fg" data-testid="outputs-hero-name">
                {file.name}
              </span>
              {change?.hasError && <span className="shrink-0 text-caption font-medium text-danger">有失败</span>}
              {change && (change.hasCounts !== false || change.hasError) && (
                <LineCounts added={change.added} removed={change.removed} />
              )}
            </div>
            <div className="truncate text-caption text-faint">
              {[
                dir,
                change ? `${change.entries.length} 次改动` : meta.label,
              ]
                .filter(Boolean)
                .join(" · ")}
            </div>
          </div>
          {options.length > 1 && (
            <SegmentedControl
              className="ml-auto"
              size="sm"
              value={view}
              onValueChange={(v) => setView(v)}
              options={options}
              aria-label="查看方式"
            />
          )}
        </header>
      )}
      {body}
      {quickAnnotateOpen && !usesRichBar && canAnnotate && (
        <QuickAnnotateDrawer
          filePath={file.path}
          fileName={file.name}
          category={meta.category}
          onAnnotateToComposer={onAnnotateToComposer}
          onClose={() => setQuickAnnotateOpen(false)}
        />
      )}
      <footer className="flex items-center gap-2 border-t border-border bg-bg/45 px-4 py-2 text-caption text-faint">
        <span className="min-w-0 flex-1 truncate" data-testid="outputs-hero-origin">
          {view === "changes"
            ? `${change?.entries.length ?? 0} 次改动`
            : !textual
              ? meta.label
              : replayed !== null
                ? "内容来自会话记录"
                : "容器里的当前文件"}
        </span>
        {!usesRichBar && canAnnotate && (
          <button
            type="button"
            data-testid="hero-quick-annotate"
            onClick={() => setQuickAnnotateOpen((v) => !v)}
            className="oc-btn-tactile inline-flex min-h-7 items-center gap-1 rounded-lg px-2.5 text-caption font-medium text-accent outline-none transition-colors hover:bg-accent-soft focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
          >
            <MessageSquarePlus size={12} strokeWidth={1.65} aria-hidden />
            批注修改
          </button>
        )}
        <CopyIconButton getText={() => file.path} label="复制路径" doneText="已复制路径" />
        {!hideDownloadInFooter && !isPreviewError && file.path.startsWith("/") && (
          <DownloadButton path={file.path} name={file.name} />
        )}
      </footer>
    </article>
  );
}

function MediaHero({
  media,
  compact = false,
  hideNameInFooter = false,
  hideDownloadInFooter = false,
  onAnnotateToComposer,
}: {
  media: OutputMedia;
  compact?: boolean;
  hideNameInFooter?: boolean;
  hideDownloadInFooter?: boolean;
  onAnnotateToComposer?: (draft: string) => void;
}) {
  const [annotateOpen, setAnnotateOpen] = useState(false);
  if (compact) {
    return (
      <article className="flex min-h-0 flex-1 flex-col bg-surface" data-testid="outputs-hero" data-compact="true" aria-label={`图片 ${media.name}`}>
        <div className="flex-1">
          <LazyBoundary fallback={<PreviewFallback />}>
            <MediaPreview src={media.src} kind={media.kind} name={media.name} />
          </LazyBoundary>
        </div>
        <div className="wb-bottom-dock">
          {annotateOpen && (
            <QuickAnnotateDrawer
              filePath={media.src}
              fileName={media.name}
              category="media"
              onAnnotateToComposer={onAnnotateToComposer}
              onClose={() => setAnnotateOpen(false)}
            />
          )}
          <WorkbenchBottomBar
            trailing={<FileOverflowMenu path={media.src} name={media.name} showOpenInNewWindow={false} />}
            annotate={{
              label: "批注修改",
              active: annotateOpen,
              testId: "hero-quick-annotate",
              onClick: () => setAnnotateOpen((v) => !v),
            }}
          />
        </div>
      </article>
    );
  }
  return (
    <article className="flex min-h-0 flex-1 flex-col bg-surface" data-testid="outputs-hero" aria-label={`图片 ${media.name}`}>
      <LazyBoundary fallback={<PreviewFallback />}>
        <MediaPreview src={media.src} kind={media.kind} name={media.name} />
      </LazyBoundary>
      {annotateOpen && (
        <QuickAnnotateDrawer
          filePath={media.src}
          fileName={media.name}
          category="media"
          onAnnotateToComposer={onAnnotateToComposer}
          onClose={() => setAnnotateOpen(false)}
        />
      )}
      <footer className="flex items-center gap-2 border-t border-border bg-bg/45 px-4 py-2 text-caption text-faint">
        {hideNameInFooter ? (
          <span className="min-w-0 flex-1 truncate" title={media.src}>
            媒体产物
          </span>
        ) : (
          <span className="min-w-0 flex-1 truncate font-medium text-fg" data-testid="outputs-hero-name" title={media.src}>
            {media.name}
          </span>
        )}
        <button
          type="button"
          data-testid="hero-quick-annotate"
          onClick={() => setAnnotateOpen((v) => !v)}
          className="oc-btn-tactile inline-flex min-h-7 items-center gap-1 rounded-lg px-2.5 text-caption font-medium text-accent outline-none transition-colors hover:bg-accent-soft focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
        >
          <MessageSquarePlus size={12} strokeWidth={1.65} aria-hidden />
          批注修改
        </button>
        <CopyIconButton getText={() => media.src} label="复制路径" doneText="已复制路径" />
        {!hideDownloadInFooter && media.src.startsWith("/") && <DownloadButton path={media.src} name={media.name} />}
      </footer>
    </article>
  );
}

type SessionAggregatedOutputs = {
  outputs: TurnOutputs;
  fileTurnIndex: Map<string, number>;
  turnsWithDeliverables: number;
  totalDeliverables: number;
};

/** 跨轮聚合本次会话的全部交付物：按最新轮次优先排序并按路径去重，同名文件跨轮改动自动合并统计。 */
export function collectAllSessionOutputs(turns: readonly WorkTurn[]): SessionAggregatedOutputs {
  const fileMap = new Map<string, OutputFile>();
  const fileOrder: string[] = [];
  const fileTurnIndex = new Map<string, number>();
  const media: OutputMedia[] = [];
  const seenMedia = new Set<string>();
  const links: TurnOutputs["links"] = [];
  const seenLinks = new Set<string>();
  const sources: TurnOutputs["sources"] = [];
  const seenSources = new Set<string>();
  let turnsWithDeliverables = 0;

  for (let ti = turns.length - 1; ti >= 0; ti -= 1) {
    const turn = turns[ti];
    if (!turn) continue;
    const o = collectTurnOutputs(turn);
    if (o.files.length + o.media.length > 0) turnsWithDeliverables += 1;

    for (const f of o.files) {
      const existing = fileMap.get(f.path);
      if (!existing) {
        fileOrder.push(f.path);
        fileTurnIndex.set(f.path, ti);
        fileMap.set(f.path, {
          ...f,
          change: f.change ? { ...f.change, entries: [...f.change.entries] } : undefined,
        });
      } else if (f.change) {
        if (!existing.change) {
          existing.change = { ...f.change, entries: [...f.change.entries] };
        } else {
          existing.change = {
            ...existing.change,
            entries: [...f.change.entries, ...existing.change.entries],
            added: existing.change.added + f.change.added,
            removed: existing.change.removed + f.change.removed,
            hasCounts: existing.change.hasCounts !== false && f.change.hasCounts !== false,
            hasError: existing.change.hasError || f.change.hasError,
            running: existing.change.running || f.change.running,
          };
        }
      }
    }

    for (const m of o.media) {
      if (seenMedia.has(m.src)) continue;
      seenMedia.add(m.src);
      media.push(m);
    }

    for (const l of o.links) {
      if (seenLinks.has(l.url)) continue;
      seenLinks.add(l.url);
      links.push(l);
    }

    for (const s of o.sources) {
      if (seenSources.has(s.url)) continue;
      seenSources.add(s.url);
      sources.push(s);
    }
  }

  const files = fileOrder.map((p) => fileMap.get(p)!);
  return {
    outputs: { files, media, links, sources },
    fileTurnIndex,
    turnsWithDeliverables,
    totalDeliverables: files.length + media.length,
  };
}

function buildAdHocTarget(target: TargetOutputRequest): { file?: OutputFile; media?: OutputMedia } {
  const rawPath = target.path?.trim();
  if (!rawPath) return {};
  const name = target.title?.trim() || baseName(rawPath);
  const ext = extOf(rawPath);
  if (["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "avif"].includes(ext)) {
    return { media: { src: rawPath, kind: "image", name } };
  }
  if (["mp4", "webm", "mov", "mkv"].includes(ext)) {
    return { media: { src: rawPath, kind: "video", name } };
  }
  if (["mp3", "wav", "ogg", "m4a", "flac", "aac"].includes(ext)) {
    return { media: { src: rawPath, kind: "audio", name } };
  }
  return {
    file: {
      path: rawPath,
      name,
      kind: outputKindOf(rawPath),
    },
  };
}

function OutputsScopeSwitch({
  scope,
  totalDeliverables,
  turnsWithDeliverables,
  onChange,
}: {
  scope: "all" | "turn";
  totalDeliverables: number;
  turnsWithDeliverables: number;
  onChange: (next: "all" | "turn") => void;
}) {
  return (
    <div
      className="flex shrink-0 items-center justify-between gap-2 border-b border-border/70 bg-bg/45 px-4 py-1.5"
      data-testid="outputs-scope-switch"
    >
      <div className="oc-surface-recessed inline-flex items-center gap-0.5 rounded-lg p-0.5" role="group" aria-label="产出查看范围">
        <button
          type="button"
          aria-pressed={scope === "all"}
          data-testid="outputs-scope-all"
          onClick={() => onChange("all")}
          className={cn(
            "oc-btn-tactile inline-flex h-6 items-center gap-1 rounded-sm px-2.5 text-caption font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11",
            scope === "all" ? "oc-segmented-thumb text-fg" : "text-muted hover:text-fg",
          )}
        >
          <span>全部产出</span>
          <span className="tabular-nums text-faint">({totalDeliverables})</span>
        </button>
        <button
          type="button"
          aria-pressed={scope === "turn"}
          data-testid="outputs-scope-turn"
          onClick={() => onChange("turn")}
          className={cn(
            "oc-btn-tactile inline-flex h-6 items-center gap-1 rounded-sm px-2.5 text-caption font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11",
            scope === "turn" ? "oc-segmented-thumb text-fg" : "text-muted hover:text-fg",
          )}
        >
          <span>按轮次</span>
        </button>
      </div>
      {scope === "all" && (
        <span className="truncate text-caption tabular-nums text-faint">
          跨 {turnsWithDeliverables} 轮汇总 · 最新优先
        </span>
      )}
    </div>
  );
}

export function OutputsView({
  messages,
  turns,
  index,
  running,
  targetOutput,
  onSelectTurn,
  onOpenStep,
  onAnnotateToComposer,
}: {
  messages: readonly ChatMessage[];
  turns: readonly WorkTurn[];
  /** 正在看的那一轮(下标)。 */
  index: number;
  /** 正在看的这一轮是否仍在进行。 */
  running: boolean;
  /** 从对话文件卡 / 科研报告 / 智能 UI 交付物卡外部直达的目标产物定位请求。 */
  targetOutput?: TargetOutputRequest | null;
  onSelectTurn: (index: number) => void;
  onOpenStep: (message: ToolLike) => void;
  /** 可选：批注回填至 Composer 输入框的回调。 */
  onAnnotateToComposer?: (draft: string) => void;
}) {
  const isCompact = useWorkbenchSheet() || useViewportClass() === "compact";
  const [scope, setScope] = useState<"turn" | "all">("turn");
  const [suppressScopeBar, setSuppressScopeBar] = useState(false);
  const turn = turns[index];

  useEffect(() => {
    if (targetOutput?.nonce !== undefined) {
      setScope("turn");
    }
  }, [targetOutput?.nonce]);

  const sessionAgg = turns.length >= 2 ? collectAllSessionOutputs(turns) : null;
  const currentTurnOutputs = turn ? collectTurnOutputs(turn) : null;
  const currentDeliverables = currentTurnOutputs
    ? currentTurnOutputs.files.length + currentTurnOutputs.media.length
    : 0;
  const canShowScopeSwitch = Boolean(
    sessionAgg &&
      sessionAgg.totalDeliverables > 0 &&
      (sessionAgg.turnsWithDeliverables >= 2 || sessionAgg.totalDeliverables > currentDeliverables),
  );
  const activeScope: "turn" | "all" = canShowScopeSwitch ? scope : "turn";

  if (!turn) {
    if (targetOutput?.path || targetOutput?.manifestSrc) {
      const adHoc = buildAdHocTarget(targetOutput);
      return (
        <div
          className="flex min-h-0 flex-1 flex-col overflow-y-auto"
          data-testid="outputs-view"
        >
          {adHoc.file && (
            <div className="flex min-h-0 flex-1 flex-col">
              <FileHero
                key={adHoc.file.path}
                file={adHoc.file}
                messages={messages}
                turnEnd={undefined}
                compact={isCompact}
                showCompactViewInBar={isCompact}
                onOpenStep={onOpenStep}
                onAnnotateToComposer={onAnnotateToComposer}
              />
            </div>
          )}
          {adHoc.media && (
            <div className="flex min-h-0 flex-1 flex-col">
              <MediaHero media={adHoc.media} compact={isCompact} onAnnotateToComposer={onAnnotateToComposer} />
            </div>
          )}
          {targetOutput.manifestSrc && <WorkbenchEvidenceCard manifestSrc={targetOutput.manifestSrc} />}
        </div>
      );
    }
    return (
      <div className="flex flex-1 flex-col items-center justify-center px-6 text-center" data-testid="outputs-empty">
        <div className="flex max-w-xs flex-col items-center gap-2.5 px-4 py-6">
          <span className="oc-icon-badge flex size-10 items-center justify-center rounded-xl text-faint" aria-hidden>
            <Inbox size={19} strokeWidth={1.75} />
          </span>
          <p className="text-body font-semibold text-fg">还没有产出</p>
          <p className="text-meta leading-relaxed text-muted">助手写的文件、生成的图片、查过的网页会按轮汇总在这里。</p>
        </div>
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto" data-testid="outputs-view">
      {canShowScopeSwitch && sessionAgg && !suppressScopeBar && (
        <OutputsScopeSwitch
          scope={activeScope}
          totalDeliverables={sessionAgg.totalDeliverables}
          turnsWithDeliverables={sessionAgg.turnsWithDeliverables}
          onChange={(next) => {
            setSuppressScopeBar(false);
            setScope(next);
          }}
        />
      )}
      {activeScope === "all" && sessionAgg ? (
        <AllOutputsBody
          messages={messages}
          aggregated={sessionAgg}
          compact={isCompact}
          onOpenStep={onOpenStep}
          onAnnotateToComposer={onAnnotateToComposer}
          onDetailModeChange={setSuppressScopeBar}
        />
      ) : (
        /* key:换轮时主卡片的视图选择从头来。 */
        <TurnOutputsBody
          key={turn.key}
          messages={messages}
          turn={turn}
          index={index}
          total={turns.length}
          running={running}
          compact={isCompact}
          targetOutput={targetOutput}
          sessionDeliverableTotal={canShowScopeSwitch && sessionAgg ? sessionAgg.totalDeliverables : 0}
          onSwitchToAll={canShowScopeSwitch ? () => setScope("all") : undefined}
          onSelectTurn={onSelectTurn}
          onOpenStep={onOpenStep}
          onAnnotateToComposer={onAnnotateToComposer}
          onDetailModeChange={setSuppressScopeBar}
        />
      )}
    </div>
  );
}

/** 全任务聚合视图：汇总本次会话全部轮次的去重交付物，点击单文件直接进入单层清爽精读顶栏。 */
function AllOutputsBody({
  messages,
  aggregated,
  compact,
  onOpenStep,
  onAnnotateToComposer,
  onDetailModeChange,
}: {
  messages: readonly ChatMessage[];
  aggregated: SessionAggregatedOutputs;
  compact: boolean;
  onOpenStep: (message: ToolLike) => void;
  onAnnotateToComposer?: (draft: string) => void;
  onDetailModeChange: (inUnifiedDetail: boolean) => void;
}) {
  const { outputs, fileTurnIndex } = aggregated;
  const [picked, setPicked] = useState<HeroRef | null>(null);
  const [activeCategory, setActiveCategory] = useState<DeliverableCategory | "all">("all");
  const [heroView, setHeroView] = useState<{ path: string; view: CompactHeroView } | null>(null);
  const [previewErrorPath, setPreviewErrorPath] = useState<string | null>(null);

  const valid =
    picked &&
    (picked.type === "file"
      ? outputs.files.some((f) => f.path === picked.path)
      : outputs.media.some((m) => m.src === picked.src));
  const hero = valid ? picked : null;
  const heroFile = hero?.type === "file" ? outputs.files.find((f) => f.path === hero.path) : undefined;
  const heroMedia = hero?.type === "media" ? outputs.media.find((m) => m.src === hero.src) : undefined;
  const inDetail = Boolean(heroFile || heroMedia);
  const desktopUnified = !compact && inDetail;

  useEffect(() => {
    onDetailModeChange(desktopUnified);
    return () => onDetailModeChange(false);
  }, [desktopUnified, onDetailModeChange]);

  const heroMeta = heroFile ? computeHeroMeta(heroFile, messages, undefined) : null;
  const activeHeroView: CompactHeroView | undefined =
    heroMeta && heroFile
      ? heroView?.path === heroFile.path && heroMeta.options.some((o) => o.value === heroView.view)
        ? heroView.view
        : (heroMeta.options[0]?.value ?? "changes")
      : undefined;

  const backToList = () => setPicked(null);
  const isFilePreviewError = Boolean(heroFile && activeHeroView !== "changes" && previewErrorPath === heroFile.path);
  const heroTurnIdx = heroFile ? fileTurnIndex.get(heroFile.path) : undefined;

  if (inDetail && (heroFile || heroMedia)) {
    return (
      <>
        <OutputsCompactBar
          turnIndex={0}
          turnTotal={1}
          onPrevTurn={() => {}}
          onNextTurn={() => {}}
          outputs={outputs}
          hero={hero}
          heroName={heroFile?.name ?? heroMedia?.name}
          heroTitle={heroFile?.path ?? heroMedia?.src}
          backLabel="全部产出"
          showFileName
          desktopUnified={desktopUnified}
          leadingBadge={desktopUnified && heroFile ? <ExtTile path={heroFile.path} kind={heroFile.kind} /> : undefined}
          metaAddon={
            desktopUnified ? (
              <span className="flex shrink-0 items-center gap-1.5">
                {heroFile?.change?.hasError && <span className="text-caption font-medium text-danger">有失败</span>}
                {heroFile?.change && (heroFile.change.hasCounts !== false || heroFile.change.hasError) && (
                  <LineCounts added={heroFile.change.added} removed={heroFile.change.removed} />
                )}
                {heroTurnIdx !== undefined && (
                  <span className="hidden rounded-full border border-border bg-bg px-2 py-0.5 text-caption tabular-nums text-faint sm:inline-flex">
                    第 {heroTurnIdx + 1} 轮
                  </span>
                )}
              </span>
            ) : undefined
          }
          trailingAction={
            desktopUnified ? (
              heroFile && !isFilePreviewError && heroFile.path.startsWith("/") ? (
                <DownloadButton path={heroFile.path} name={heroFile.name} />
              ) : heroMedia && heroMedia.src.startsWith("/") ? (
                <DownloadButton path={heroMedia.src} name={heroMedia.name} />
              ) : undefined
            ) : undefined
          }
          onBackToList={backToList}
          onPick={(ref) => setPicked(ref)}
          view={activeHeroView}
          viewOptions={heroMeta?.options}
          onChangeView={heroFile ? (v) => setHeroView({ path: heroFile.path, view: v }) : undefined}
        />
        <div className="flex min-h-0 flex-1 flex-col">
          {heroFile ? (
            <FileHero
              key={heroFile.path}
              file={heroFile}
              messages={messages}
              turnEnd={undefined}
              compact={compact}
              hideHeader={desktopUnified}
              hideDownloadInFooter={desktopUnified}
              controlledView={activeHeroView ?? null}
              onControlledViewChange={(v) => setHeroView({ path: heroFile.path, view: v })}
              onPreviewStatusChange={(status) =>
                setPreviewErrorPath(status === "error" ? heroFile.path : previewErrorPath === heroFile.path ? null : previewErrorPath)
              }
              showCompactViewInBar={false}
              onBackToList={backToList}
              onOpenStep={onOpenStep}
              onAnnotateToComposer={onAnnotateToComposer}
            />
          ) : heroMedia ? (
            <MediaHero
              media={heroMedia}
              compact={compact}
              hideNameInFooter={desktopUnified}
              hideDownloadInFooter={desktopUnified}
              onAnnotateToComposer={onAnnotateToComposer}
            />
          ) : null}
        </div>
      </>
    );
  }

  return (
    <DirectoryOverview
      outputs={outputs}
      hero={hero}
      activeCategory={activeCategory}
      compact={compact}
      turnIndex={0}
      turnTotal={1}
      headerTitle="全部产出"
      fileTurnIndex={fileTurnIndex}
      onPrevTurn={() => {}}
      onNextTurn={() => {}}
      onSelectCategory={setActiveCategory}
      onPick={(ref) => setPicked(ref)}
    />
  );
}

function TurnOutputsBody({
  messages,
  turn,
  index,
  total,
  running,
  compact,
  targetOutput,
  sessionDeliverableTotal = 0,
  onSwitchToAll,
  onSelectTurn,
  onOpenStep,
  onAnnotateToComposer,
  onDetailModeChange,
}: {
  messages: readonly ChatMessage[];
  turn: WorkTurn;
  index: number;
  total: number;
  running: boolean;
  compact: boolean;
  targetOutput?: TargetOutputRequest | null;
  sessionDeliverableTotal?: number;
  onSwitchToAll?: () => void;
  onSelectTurn: (index: number) => void;
  onOpenStep: (message: ToolLike) => void;
  onAnnotateToComposer?: (draft: string) => void;
  onDetailModeChange: (inUnifiedDetail: boolean) => void;
}) {
  const outputs = collectTurnOutputs(turn);
  const [picked, setPicked] = useState<HeroRef | null>(null);
  const [adHocTarget, setAdHocTarget] = useState<TargetOutputRequest | null>(null);
  const [activeCategory, setActiveCategory] = useState<DeliverableCategory | "all">("all");
  const [heroView, setHeroView] = useState<{ path: string; view: CompactHeroView } | null>(null);
  const [previewErrorPath, setPreviewErrorPath] = useState<string | null>(null);

  // 响应从主对话文件卡 / 科研报告 / 智能 UI 交付物卡点进来的精确定位请求。
  useEffect(() => {
    if (!targetOutput) return;
    setActiveCategory("all");
    const targetPath = targetOutput.path?.trim();
    if (targetPath) {
      const matchedFile = outputs.files.find((f) => matchesOutputPath(f.path, targetPath));
      if (matchedFile) {
        setPicked({ type: "file", path: matchedFile.path });
        setAdHocTarget(targetOutput.manifestSrc ? targetOutput : null);
        return;
      }
      const matchedMedia = outputs.media.find((m) => matchesOutputPath(m.src, targetPath));
      if (matchedMedia) {
        setPicked({ type: "media", src: matchedMedia.src });
        setAdHocTarget(targetOutput.manifestSrc ? targetOutput : null);
        return;
      }
      setPicked(null);
      setAdHocTarget(targetOutput);
    } else if (targetOutput.manifestSrc) {
      setAdHocTarget(targetOutput);
    }
    // biome-ignore lint/correctness/useExhaustiveDependencies: 仅响应新的定位请求 nonce，避免流式重渲覆盖用户手选
  }, [targetOutput?.nonce]);

  const deliverableCount = outputs.files.length + outputs.media.length;
  const multiDeliverable = deliverableCount > 1;
  const valid =
    picked &&
    (picked.type === "file"
      ? outputs.files.some((f) => f.path === picked.path)
      : outputs.media.some((m) => m.src === picked.src));
  const adHoc = !valid && adHocTarget?.path ? buildAdHocTarget(adHocTarget) : {};

  // 两级体验核心：多产物默认停在 Codex 文件目录总览（不盲翻）；单产物或显式选中直接进精读视图。
  const inDetail = !multiDeliverable || Boolean(valid) || Boolean(adHoc.file || adHoc.media);
  const hero = inDetail ? (valid ? picked : adHoc.file || adHoc.media ? null : pickHero(outputs)) : null;
  const heroFile =
    hero?.type === "file"
      ? outputs.files.find((f) => f.path === hero.path)
      : adHoc.file;
  const heroMedia =
    hero?.type === "media"
      ? outputs.media.find((m) => m.src === hero.src)
      : adHoc.media;
  const turnEnd = turn.rows.at(-1);
  const empty = deliverableCount + outputs.links.length + outputs.sources.length === 0;
  const fileCount = outputs.files.filter((f) => f.change).length;
  const activeManifestSrc = adHocTarget?.manifestSrc ?? null;

  const backToList = multiDeliverable
    ? () => {
        setPicked(null);
        setAdHocTarget(null);
      }
    : undefined;

  // 桌面端多产物进入精读态：自动收敛冗余 TurnBar + FileHero 头部，全部收口进单层 ~52px 清爽顶栏。
  const desktopUnifiedDetail = !compact && inDetail && Boolean(heroFile || heroMedia) && Boolean(backToList);

  useEffect(() => {
    onDetailModeChange(desktopUnifiedDetail);
    return () => onDetailModeChange(false);
  }, [desktopUnifiedDetail, onDetailModeChange]);

  const controlledBarNeeded = compact || desktopUnifiedDetail;
  const barHeroMeta = controlledBarNeeded && heroFile ? computeHeroMeta(heroFile, messages, turnEnd) : null;
  const activeBarView: CompactHeroView | undefined =
    barHeroMeta && heroFile
      ? heroView?.path === heroFile.path && barHeroMeta.options.some((o) => o.value === heroView.view)
        ? heroView.view
        : (barHeroMeta.options[0]?.value ?? "changes")
      : undefined;

  const showDetailNavBar =
    (inDetail && Boolean(heroFile || heroMedia) && (Boolean(backToList) || (compact && total > 1))) ||
    (compact && total > 1 && empty && !activeManifestSrc);

  // 单产物 + 存在本机预览链接/参考来源时，在精读视图下方展示非重复的链接与来源
  const showAuxLinksOrSources =
    inDetail && !multiDeliverable && (outputs.links.length > 0 || outputs.sources.length > 0);
  const isFilePreviewError = Boolean(heroFile && activeBarView !== "changes" && previewErrorPath === heroFile.path);

  return (
    <>
      {!compact && !desktopUnifiedDetail && (
        <TurnBar
          turn={turn}
          index={index}
          total={total}
          running={running}
          fileCount={fileCount}
          condensed={inDetail && Boolean(heroFile || heroMedia)}
          onPrev={() => onSelectTurn(index - 1)}
          onNext={() => onSelectTurn(index + 1)}
        />
      )}

      {showDetailNavBar && (
        <OutputsCompactBar
          turnIndex={index}
          turnTotal={total}
          onPrevTurn={() => onSelectTurn(index - 1)}
          onNextTurn={() => onSelectTurn(index + 1)}
          outputs={outputs}
          hero={hero}
          heroName={heroFile?.name ?? heroMedia?.name}
          heroTitle={heroFile?.path ?? heroMedia?.src}
          showFileName={compact || desktopUnifiedDetail}
          desktopUnified={desktopUnifiedDetail}
          leadingBadge={desktopUnifiedDetail && heroFile ? <ExtTile path={heroFile.path} kind={heroFile.kind} /> : undefined}
          metaAddon={
            desktopUnifiedDetail ? (
              <span className="flex shrink-0 items-center gap-1.5">
                {heroFile?.change?.hasError && <span className="text-caption font-medium text-danger">有失败</span>}
                {heroFile?.change && (heroFile.change.hasCounts !== false || heroFile.change.hasError) && (
                  <LineCounts added={heroFile.change.added} removed={heroFile.change.removed} />
                )}
                {total > 1 && (
                  <span
                    className="hidden rounded-full border border-border bg-bg px-2 py-0.5 text-caption tabular-nums text-faint sm:inline-flex"
                    data-testid="outputs-turn-counter"
                  >
                    第 {index + 1} / {total} 轮
                  </span>
                )}
              </span>
            ) : undefined
          }
          trailingAction={
            desktopUnifiedDetail ? (
              heroFile && !isFilePreviewError && heroFile.path.startsWith("/") ? (
                <DownloadButton path={heroFile.path} name={heroFile.name} />
              ) : heroMedia && heroMedia.src.startsWith("/") ? (
                <DownloadButton path={heroMedia.src} name={heroMedia.name} />
              ) : undefined
            ) : undefined
          }
          onBackToList={backToList}
          onPick={(ref) => {
            setAdHocTarget(null);
            setPicked(ref);
          }}
          view={controlledBarNeeded ? activeBarView : undefined}
          viewOptions={controlledBarNeeded ? barHeroMeta?.options : undefined}
          onChangeView={controlledBarNeeded && heroFile ? (v) => setHeroView({ path: heroFile.path, view: v }) : undefined}
        />
      )}

      {inDetail && (heroFile || heroMedia) ? (
        <div className="flex min-h-0 flex-1 flex-col">
          {heroFile ? (
            <FileHero
              key={heroFile.path}
              file={heroFile}
              messages={messages}
              turnEnd={turnEnd}
              compact={compact}
              singleFileDesktop={!compact && !multiDeliverable}
              hideHeader={desktopUnifiedDetail}
              hideDownloadInFooter={desktopUnifiedDetail}
              controlledView={controlledBarNeeded ? (activeBarView ?? null) : undefined}
              onControlledViewChange={controlledBarNeeded ? (v) => setHeroView({ path: heroFile.path, view: v }) : undefined}
              onPreviewStatusChange={(status) =>
                setPreviewErrorPath(status === "error" ? heroFile.path : previewErrorPath === heroFile.path ? null : previewErrorPath)
              }
              showCompactViewInBar={compact && !showDetailNavBar}
              onBackToList={backToList}
              onOpenStep={onOpenStep}
              onAnnotateToComposer={onAnnotateToComposer}
            />
          ) : heroMedia ? (
            <MediaHero
              media={heroMedia}
              compact={compact}
              hideNameInFooter={desktopUnifiedDetail}
              hideDownloadInFooter={desktopUnifiedDetail}
              onAnnotateToComposer={onAnnotateToComposer}
            />
          ) : null}
          {showAuxLinksOrSources && (
            <DirectoryOverview
              outputs={outputs}
              hero={hero}
              activeCategory="all"
              compact={compact}
              turnIndex={index}
              turnTotal={total}
              onPrevTurn={() => onSelectTurn(index - 1)}
              onNextTurn={() => onSelectTurn(index + 1)}
              onSelectCategory={setActiveCategory}
              onPick={(ref) => {
                setAdHocTarget(null);
                setPicked(ref);
              }}
              includeFilesAndMedia={false}
            />
          )}
        </div>
      ) : !empty ? (
        <DirectoryOverview
          outputs={outputs}
          hero={hero}
          activeCategory={activeCategory}
          compact={compact}
          turnIndex={index}
          turnTotal={total}
          onPrevTurn={() => onSelectTurn(index - 1)}
          onNextTurn={() => onSelectTurn(index + 1)}
          onSelectCategory={setActiveCategory}
          onPick={(ref) => {
            setAdHocTarget(null);
            setPicked(ref);
          }}
        />
      ) : !activeManifestSrc ? (
        <div
          className="flex flex-1 flex-col items-center justify-center gap-2.5 px-6 py-12 text-center"
          data-testid="outputs-none"
        >
          <span
            className={cn(
              "flex size-10 items-center justify-center rounded-xl",
              running ? "oc-icon-badge-accent" : "oc-icon-badge text-faint",
            )}
            aria-hidden
          >
            {running ? <Spinner size={18} className="text-accent" /> : <FileText size={19} strokeWidth={1.75} />}
          </span>
          <p className="text-body font-semibold text-fg">{running ? "这一轮还在进行" : "这一轮没有产出文件"}</p>
          <p className="max-w-xs text-meta leading-relaxed text-muted">
            {running ? "写出的文件、生成的图片和查过的网页会出现在这里。" : "回答在左侧对话里；展开左侧完成摘要即可查看本轮执行过程。"}
          </p>
          {onSwitchToAll && sessionDeliverableTotal > 0 && (
            <button
              type="button"
              onClick={onSwitchToAll}
              data-testid="outputs-empty-switch-all"
              className="oc-btn-tactile oc-btn-secondary-craft mt-1 inline-flex min-h-8 items-center gap-1.5 rounded-lg px-3 text-caption font-medium text-fg focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
            >
              查看本次会话全部 {sessionDeliverableTotal} 项产出
            </button>
          )}
        </div>
      ) : null}

      {activeManifestSrc && <WorkbenchEvidenceCard manifestSrc={activeManifestSrc} />}
    </>
  );
}
