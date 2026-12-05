/**
 * 全格式交付物富预览与带位置批注组件（OCV5-811，通过 React.lazy 懒加载，不进首屏主包）。
 *
 * 覆盖高频代码 / 科研 / 办公交付物：
 *   - 表格预览器（CSV / TSV）：搜索过滤、列排序、粘性表头、数值列快览、行列计数、一键复制 CSV 切片、按行批注；
 *   - 幻灯片逐页预览器（Marp / Markdown `---` 分页）：16:9 画布、左右翻页、缩略页码条、演讲备注、单页批注；
 *   - 二进制 Office 优雅卡（PPTX / XLSX / DOCX）：清晰元信息 + 下载 + 一键让 Agent 导出预览/转换大纲；
 *   - 长文档阅读器（Markdown）：可折叠 H1–H3 目录、字数/阅读时长统计、选中章节批注、可选切换幻灯片模式；
 *   - PDF 论文/文档预览：受限安全读取并内嵌浏览器 PDF 视图，失败或超限时优雅回退下载与让 Agent 提炼要点；
 *   - 顶部统一交付物操作条：类型徽章、路径、下载、复制路径、新窗打开、「批注让 Agent 修改」。
 */
import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  ChevronDown,
  ChevronLeft,
  Copy,
  Download,
  ExternalLink,
  FileSpreadsheet,
  FileText,
  MessageSquarePlus,
  PencilLine,
  Presentation,
  RotateCw,
  Search,
} from "lucide-react";
import {
  Component,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useViewportClass } from "../../hooks/useMdViewport";
import { useOptionalAuth } from "../../hooks/useProjectScope";
import type { AuthSession } from "../../lib/types";
import { cn } from "../../lib/utils";
import { Markdown } from "../Markdown";
import {
  CODE_HIGHLIGHT_MAX_CHARS,
  MARKDOWN_RENDER_MAX_CHARS,
  PDF_PREVIEW_MAX_BYTES,
  codeLanguageOf,
  fenceCode,
  fetchSignedCapped,
  looksLikePdf,
} from "../project/outputPreview";
import { Badge, Button, IconButton, Skeleton, Spinner, useToast } from "../ui";
import { AtelierIcon } from "../ui/AtelierIcons";
import {
  type AnnotationAnchor,
  type DeliverableMeta,
  type ParsedDeck,
  type ParsedTable,
  classifyDeliverable,
  extractMarkdownOutline,
  filterAndSortTableRows,
  parseDelimitedTable,
  parseMarkdownSlides,
  serializeCsvSlice,
} from "./deliverablePreview";
import { useFreshSignedUrl, useSignedDownload } from "./media";
import { scrollContainerTo } from "./stickToBottom";
import { AnnotationComposer, FileOverflowMenu, WorkbenchBottomBar, useWorkbenchSheet } from "./WorkbenchBottomBar";
import { baseName, displayDir } from "./workbench";
import "./workbenchPreview.css";

const OFFICE_NATIVE_EXT_RE = /\.(pptx|docx|xlsx)$/i;

function createLazyOfficeRichPreview() {
  return lazy(() =>
    import("./OfficeRichPreview").catch((err) => {
      LazyOfficeRichPreview = createLazyOfficeRichPreview();
      throw err;
    }),
  );
}
let LazyOfficeRichPreview = createLazyOfficeRichPreview();

class OfficePreviewFallbackBoundary extends Component<
  { fallback: ReactNode; children: ReactNode },
  { failed: boolean }
> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}

export type DeliverableRichPreviewProps = {
  path: string;
  name?: string;
  /** 文本型交付物（CSV/TSV/Markdown/HTML/代码等）的内容；二进制 Office / PDF 可省略。 */
  text?: string | null;
  /** 外部明确指定的元信息（缺省自动按路径与正文分类）。 */
  meta?: DeliverableMeta;
  /** 可选认证会话（缺省取工作区上下文，供 Office 零轮次预览调用受保护 API）。 */
  auth?: AuthSession | null;
  /** 可选回调：将生成的结构化批注修改指令直接注入左侧 Composer 输入框。 */
  onAnnotateToComposer?: (draft: string) => void;
  /** 是否显示顶部统一交付物操作条（默认 true）。 */
  showActionBar?: boolean;
  /** 可选：多文件模式下预览失败时提供「返回文件列表」入口。 */
  onBackToList?: () => void;
  /** 可选：通知父级当前富预览是否处于不可读/报错态。 */
  onPreviewError?: (failed: boolean) => void;
};

type BadgeTone = "accent" | "info" | "success" | "warning" | "neutral";

function badgeToneFor(meta: DeliverableMeta): BadgeTone {
  switch (meta.category) {
    case "slides":
      return "accent";
    case "spreadsheet":
      return "success";
    case "document":
      return "info";
    case "pdf":
      return "warning";
    case "html":
      return "accent";
    default:
      return "neutral";
  }
}

function formatCompactNumber(n: number): string {
  if (!Number.isFinite(n)) return "-";
  if (Math.abs(n) >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (Math.abs(n) >= 10_000) return `${(n / 1_000).toFixed(1)}k`;
  return Number.isInteger(n) ? String(n) : n.toFixed(2).replace(/\.?0+$/, "");
}

function usePromptDispatch(onAnnotateToComposer?: (draft: string) => void) {
  const toast = useToast();
  return useCallback(
    async (prompt: string, successLabel = "已填入输入框，可直接发送给助手") => {
      if (onAnnotateToComposer) {
        onAnnotateToComposer(prompt);
        toast(successLabel, "success");
        return true;
      }
      try {
        await navigator.clipboard.writeText(prompt);
        toast("已复制修改指令，粘贴到输入框即可让助手处理", "success");
        return true;
      } catch {
        toast("无法自动填入或复制，请手动复制指令", "error");
        return false;
      }
    },
    [onAnnotateToComposer, toast],
  );
}

// ── 顶部统一交付物操作条 + 内联批注回填面板 ─────────────────────────────

function UnifiedActionBar({
  path,
  name,
  meta,
  compact,
  annotateOpen,
  canAnnotate = true,
  onToggleAnnotate,
}: {
  path: string;
  name: string;
  meta: DeliverableMeta;
  compact: boolean;
  annotateOpen: boolean;
  canAnnotate?: boolean;
  onToggleAnnotate: () => void;
}) {
  const dir = displayDir(path);
  const readablePath = dir ? `${dir}/${name}` : path;
  const showPath = !compact && !path.startsWith("/api/media/");

  return (
    <div className="wb-action-bar" data-testid="deliverable-action-bar">
      <div className="wb-action-meta">
        <Badge tone={badgeToneFor(meta)} size="sm" data-testid="deliverable-type-badge" className="shrink-0">
          {meta.label} · {meta.shortBadge}
        </Badge>
        {showPath && (
          <span className="wb-action-path hidden sm:inline" title={path}>
            {readablePath}
          </span>
        )}
      </div>
      <div className="wb-action-controls">
        {canAnnotate && (
          <Button
            type="button"
            size="sm"
            variant={annotateOpen ? "accent" : "secondary"}
            onClick={onToggleAnnotate}
            data-testid="deliverable-annotate-trigger"
            className="h-8 gap-1.5 px-2.5 text-meta whitespace-nowrap"
          >
            <PencilLine size={13} aria-hidden />
            批注修改
          </Button>
        )}
        <FileOverflowMenu path={path} name={name} />
      </div>
    </div>
  );
}

// ── 表格预览器（CSV / TSV） ─────────────────────────────────────────────

function SpreadsheetView({
  text,
  delimiter,
  onAnnotateRow,
}: {
  text: string;
  delimiter: "," | "\t";
  onAnnotateRow: (anchor: AnnotationAnchor, excerpt: string) => void;
}) {
  const toast = useToast();
  const table: ParsedTable = useMemo(() => parseDelimitedTable(text, { delimiter }), [text, delimiter]);
  const [query, setQuery] = useState("");
  const [sortCol, setSortCol] = useState<number | null>(null);
  const [sortDir, setSortDir] = useState<"asc" | "desc">("asc");

  const visibleRows = useMemo(
    () => filterAndSortTableRows(table, { query, sortCol, sortDir }),
    [table, query, sortCol, sortDir],
  );

  const numericCols = useMemo(
    () => table.columnStats.filter((c) => c.isNumeric && c.avg !== undefined).slice(0, 3),
    [table.columnStats],
  );

  const toggleSort = (colIdx: number) => {
    if (sortCol !== colIdx) {
      setSortCol(colIdx);
      setSortDir("asc");
    } else if (sortDir === "asc") {
      setSortDir("desc");
    } else {
      setSortCol(null);
    }
  };

  const copySlice = async () => {
    const csv = serializeCsvSlice(table.headers, visibleRows);
    try {
      await navigator.clipboard.writeText(csv);
      toast(`已复制 ${Math.min(visibleRows.length, 200)} 行 CSV 切片`, "success");
    } catch {
      toast("复制失败，请手动选中表格内容", "error");
    }
  };

  if (table.totalColumns === 0) {
    return (
      <div className="px-5 py-8 text-center text-meta text-muted" data-testid="spreadsheet-empty">
        表格为空，暂没有可展示的数据行。
      </div>
    );
  }

  return (
    <div data-testid="deliverable-spreadsheet">
      <div className="wb-table-toolbar">
        <label className="relative flex min-w-40 flex-1 items-center">
          <Search size={13} aria-hidden className="pointer-events-none absolute left-2.5 text-faint" />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="筛选表格行…"
            aria-label="筛选表格内容"
            data-testid="spreadsheet-filter"
            className="oc-field-control h-8 w-full rounded-lg pr-2.5 pl-8 text-base text-fg outline-none placeholder:text-faint md:text-sm"
          />
        </label>
        <span className="text-caption tabular-nums text-muted" data-testid="spreadsheet-counts">
          {query.trim()
            ? `匹配 ${visibleRows.length} / ${table.rows.length} 行`
            : `共 ${table.totalRows} 行 · ${table.totalColumns} 列`}
          {table.truncated ? `（已安全渲染前 ${table.rows.length} 行）` : ""}
        </span>
        <Button type="button" size="sm" variant="secondary" onClick={() => void copySlice()} data-testid="spreadsheet-copy-csv">
          <Copy size={12} aria-hidden />
          复制 CSV 切片
        </Button>
      </div>

      {numericCols.length > 0 && (
        <div className="wb-table-stats" data-testid="spreadsheet-numeric-stats">
          {numericCols.map((c) => (
            <span key={c.index} className="wb-stat-pill">
              <strong className="font-medium text-fg">{c.name}</strong>
              <span className="tabular-nums">
                均值 {formatCompactNumber(c.avg ?? 0)} · 区间 {formatCompactNumber(c.min ?? 0)}–{formatCompactNumber(c.max ?? 0)}
              </span>
            </span>
          ))}
        </div>
      )}

      <div className="wb-table-scroll">
        <table className="wb-data-table">
          <thead>
            <tr>
              <th scope="col" className="wb-row-gutter px-2 py-2 text-caption font-medium">
                #
              </th>
              {table.headers.map((h, i) => {
                const sorted = sortCol === i;
                return (
                  <th
                    // biome-ignore lint/suspicious/noArrayIndexKey: 列位置与数据槽位严格对应
                    key={i}
                    scope="col"
                    aria-sort={sorted ? (sortDir === "asc" ? "ascending" : "descending") : "none"}
                  >
                    <button type="button" className="wb-th-btn" onClick={() => toggleSort(i)}>
                      <span className="truncate">{h}</span>
                      {sorted ? (
                        sortDir === "asc" ? (
                          <ArrowUp size={12} aria-hidden className="shrink-0 text-accent" />
                        ) : (
                          <ArrowDown size={12} aria-hidden className="shrink-0 text-accent" />
                        )
                      ) : (
                        <ArrowUpDown size={11} aria-hidden className="shrink-0 text-faint" />
                      )}
                    </button>
                  </th>
                );
              })}
              <th scope="col" className="wb-row-action-cell px-2 py-2 text-caption font-medium text-faint">
                批注
              </th>
            </tr>
          </thead>
          <tbody>
            {visibleRows.length === 0 ? (
              <tr>
                <td colSpan={table.totalColumns + 2} className="py-6 text-center text-meta text-muted">
                  没有匹配「{query}」的数据行
                </td>
              </tr>
            ) : (
              visibleRows.map((row) => {
                const summary = row.cells
                  .map((v, idx) => (v.trim() ? `${table.headers[idx]}: ${v.trim()}` : ""))
                  .filter(Boolean)
                  .slice(0, 3)
                  .join("，");
                return (
                  <tr key={row.rowNumber} data-testid="spreadsheet-row">
                    <td className="wb-row-gutter">{row.rowNumber}</td>
                    {row.cells.map((cell, ci) => (
                      <td
                        // biome-ignore lint/suspicious/noArrayIndexKey: 单元格按列序排列
                        key={ci}
                        title={cell}
                        className={cn(table.columnStats[ci]?.isNumeric && "text-right tabular-nums")}
                      >
                        {cell}
                      </td>
                    ))}
                    <td className="wb-row-action-cell">
                      <IconButton
                        size="sm"
                        shape="square"
                        aria-label={`批注第 ${row.rowNumber} 行`}
                        title={`批注第 ${row.rowNumber} 行`}
                        onClick={() =>
                          onAnnotateRow(
                            {
                              kind: "table-row",
                              rowNumber: row.rowNumber,
                              columnsSummary: summary.slice(0, 60),
                            },
                            summary,
                          )
                        }
                      >
                        <MessageSquarePlus size={13} />
                      </IconButton>
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}

// ── 幻灯片逐页预览器（Markdown Slides） ─────────────────────────────────

function SlideDeckView({
  deck,
  annotateOpen,
  annotationDock,
  fileOverflow,
  onSwitchToDoc,
  onAnnotateSlide,
  onCloseAnnotate,
}: {
  deck: ParsedDeck;
  annotateOpen: boolean;
  annotationDock: ReactNode;
  fileOverflow?: ReactNode;
  onSwitchToDoc?: () => void;
  onAnnotateSlide: (anchor: AnnotationAnchor, excerpt: string) => void;
  onCloseAnnotate: () => void;
}) {
  const [pageIdx, setPageIdx] = useState(0);
  const [showNotes, setShowNotes] = useState(false);
  const total = deck.slides.length;
  const safeIdx = Math.max(0, Math.min(pageIdx, Math.max(0, total - 1)));
  const slide = deck.slides[safeIdx];

  const handleKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key === "ArrowLeft" && safeIdx > 0) {
      e.preventDefault();
      setPageIdx(safeIdx - 1);
    } else if (e.key === "ArrowRight" && safeIdx < total - 1) {
      e.preventDefault();
      setPageIdx(safeIdx + 1);
    }
  };

  if (!slide) {
    return <div className="px-5 py-8 text-center text-meta text-muted">未检测到可展示的幻灯片页面。</div>;
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="deliverable-slides" onKeyDown={handleKeyDown}>
      <div className="wb-slides-wrap flex-1">
        {/* 16:9 精致画布 */}
        <div className="wb-slide-stage" data-testid="slide-stage">
          <div className="text-body">
            <Markdown readOnly signMedia autoDetectCode={false}>
              {slide.markdown}
            </Markdown>
          </div>
          <span className="wb-slide-page-badge">
            {slide.index} / {total}
          </span>
        </div>

        {slide.notes && (
          <div className="wb-slide-notes">
            <button
              type="button"
              aria-expanded={showNotes}
              onClick={() => setShowNotes((v) => !v)}
              className="flex w-full items-center gap-1.5 text-left text-caption font-medium text-muted outline-none hover:text-fg focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
            >
              <ChevronDown size={13} className={cn("transition-transform", !showNotes && "-rotate-90")} aria-hidden />
              演讲者备注
            </button>
            {showNotes && <p className="mt-1.5 whitespace-pre-wrap text-meta text-fg">{slide.notes}</p>}
          </div>
        )}

        {/* 缩略页码条 */}
        <nav aria-label="幻灯片页码条" className="wb-slide-strip" data-testid="slide-strip">
          {deck.slides.map((item, idx) => {
            const active = idx === safeIdx;
            return (
              <button
                key={item.index}
                type="button"
                aria-current={active ? "true" : undefined}
                data-testid="slide-thumb"
                onClick={() => setPageIdx(idx)}
                className="wb-slide-thumb"
              >
                <span className="text-caption font-semibold tabular-nums text-accent">P{item.index}</span>
                <span className="w-full truncate text-caption text-fg">{item.title}</span>
              </button>
            );
          })}
        </nav>
      </div>

      <div className="wb-bottom-dock">
        {annotationDock}
        <WorkbenchBottomBar
          slide={{
            page: slide.index,
            total,
            onPrev: () => setPageIdx((i) => Math.max(0, i - 1)),
            onNext: () => setPageIdx((i) => Math.min(total - 1, i + 1)),
          }}
          modeToggle={onSwitchToDoc ? { label: "文档", icon: "doc", onClick: onSwitchToDoc } : undefined}
          trailing={fileOverflow}
          annotate={{
            label: "批注修改",
            ariaLabel: `批注第 ${slide.index} 页`,
            active: annotateOpen,
            testId: "slide-annotate-current",
            onClick: () => {
              if (annotateOpen) {
                onCloseAnnotate();
                return;
              }
              onAnnotateSlide(
                { kind: "slide", page: slide.index, title: slide.title },
                slide.markdown.slice(0, 180),
              );
            },
          }}
        />
      </div>
    </div>
  );
}

// ── 长文档阅读器（Markdown + 大纲目录 + 字数/时长） ─────────────────────

function normalizeHeadingText(raw: string | null | undefined): string {
  return (raw ?? "").replace(/\s+/g, " ").trim();
}

function findScrollableWorkbenchAncestor(el: HTMLElement): HTMLElement | null {
  let cur: HTMLElement | null = el.parentElement;
  while (cur) {
    if (
      cur.matches('[data-testid="outputs-hero-body"], [data-testid="output-viewer"], [data-testid="outputs-view"]') &&
      cur.scrollHeight > cur.clientHeight
    ) {
      const ov = getComputedStyle(cur).overflowY;
      if (ov === "auto" || ov === "scroll" || ov === "overlay") return cur;
    }
    cur = cur.parentElement;
  }
  return null;
}

function LongDocumentView({
  text,
  path,
  compact,
  annotateOpen,
  annotationDock,
  fileOverflow,
  onToggleAnnotate,
  onCloseAnnotate,
  onAnnotateSection,
}: {
  text: string;
  path: string;
  compact: boolean;
  annotateOpen: boolean;
  annotationDock: ReactNode;
  fileOverflow?: ReactNode;
  onToggleAnnotate: () => void;
  onCloseAnnotate: () => void;
  onAnnotateSection: (anchor: AnnotationAnchor, excerpt: string) => void;
}) {
  const analysis = useMemo(() => extractMarkdownOutline(text), [text]);
  const deck = useMemo(() => parseMarkdownSlides(text, path), [text, path]);
  // 流式写入期间首段尚未出现 `---` 或第 2 个标题时，不提前锁死模式；仅在用户显式点击切换后记录覆盖态。
  const [slideModeOverride, setSlideModeOverride] = useState<boolean | null>(null);
  const [outlineOpenOverride, setOutlineOpenOverride] = useState<boolean | null>(null);
  const [activeHeadingId, setActiveHeadingId] = useState<string | null>(null);
  const docBodyRef = useRef<HTMLDivElement>(null);

  const slideMode = slideModeOverride ?? deck.isSlideDeck;
  // 移动端紧凑态默认折叠目录让正文首屏直达；桌面宽屏 ≥2 标题默认展开。
  const outlineOpen = outlineOpenOverride ?? (!compact && analysis.headings.length >= 2);

  // 为渲染后的 H1–H3 注入确定性 id，供大纲点击精准定位与无障碍关联。
  useEffect(() => {
    const body = docBodyRef.current;
    if (!body || analysis.headings.length === 0) return;
    const nodes = body.querySelectorAll<HTMLElement>("h1, h2, h3");
    nodes.forEach((node, i) => {
      const h = analysis.headings[i];
      if (h && !node.id) node.id = h.id;
    });
  }, [analysis.headings, text]);

  const scrollToHeading = useCallback(
    (h: { id: string; text: string }, index: number) => {
      setActiveHeadingId(h.id);
      const body = docBodyRef.current;
      if (!body) return;
      const nodes = Array.from(body.querySelectorAll<HTMLElement>("h1, h2, h3"));
      if (nodes.length === 0) return;
      const targetText = normalizeHeadingText(h.text);
      const byIndex = nodes[index];
      const target =
        (byIndex && normalizeHeadingText(byIndex.textContent) === targetText ? byIndex : null) ??
        nodes.find((el) => el.id === h.id) ??
        nodes.find((el) => normalizeHeadingText(el.textContent) === targetText) ??
        byIndex;
      if (!target) return;
      if (!target.id) target.id = h.id;

      // OCV5-95 滚动单 writer 约束：仅滚动 Workbench 自身正文容器，严禁触发聊天消息列表滚动。
      const workbenchScroller = findScrollableWorkbenchAncestor(target);
      if (workbenchScroller) {
        const containerRect = workbenchScroller.getBoundingClientRect();
        const targetRect = target.getBoundingClientRect();
        const nextTop = Math.max(0, workbenchScroller.scrollTop + (targetRect.top - containerRect.top) - 12);
        scrollContainerTo(workbenchScroller, nextTop);
      }
    },
    [],
  );

  if (slideMode && deck.slides.length >= 2) {
    return (
      <SlideDeckView
        deck={deck}
        annotateOpen={annotateOpen}
        annotationDock={annotationDock}
        fileOverflow={fileOverflow}
        onSwitchToDoc={() => setSlideModeOverride(false)}
        onAnnotateSlide={onAnnotateSection}
        onCloseAnnotate={onCloseAnnotate}
      />
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="deliverable-document">
      <div className="wb-doc-bar" data-testid="doc-stats-bar">
        <span className="truncate text-caption tabular-nums text-faint">
          约 {analysis.stats.wordCount.toLocaleString("zh-CN")} 字 · 阅读约 {analysis.stats.readingMinutes} 分钟
          {analysis.stats.tableCount > 0 ? ` · ${analysis.stats.tableCount} 表格` : ""}
          {analysis.stats.codeBlockCount > 0 ? ` · ${analysis.stats.codeBlockCount} 代码块` : ""}
        </span>
      </div>

      {outlineOpen && analysis.headings.length > 0 && (
        <nav aria-label="文档大纲目录" className="wb-doc-outline" data-testid="doc-outline-list">
          <ol className="space-y-0.5">
            {analysis.headings.map((h, idx) => {
              const active = activeHeadingId === h.id;
              return (
                <li
                  key={h.id}
                  className={cn(
                    "wb-outline-item",
                    h.level === 2 && "pl-4",
                    h.level === 3 && "pl-7",
                    active && "bg-accent-soft/60",
                  )}
                >
                  <button
                    type="button"
                    aria-current={active ? "location" : undefined}
                    onClick={() => scrollToHeading(h, idx)}
                    className="min-w-0 flex-1 truncate text-left text-meta text-fg outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
                    title={`${h.text}（第 ${h.line} 行）`}
                  >
                    {h.text}
                  </button>
                  <span className="shrink-0 text-caption tabular-nums text-faint">L{h.line}</span>
                  <button
                    type="button"
                    aria-label={`批注章节 ${h.text}`}
                    title={`批注章节「${h.text}」`}
                    onClick={() => {
                      scrollToHeading(h, idx);
                      onAnnotateSection(
                        { kind: "section", heading: h.text, line: h.line },
                        `${"#".repeat(h.level)} ${h.text}`,
                      );
                    }}
                    className="shrink-0 rounded px-1.5 py-0.5 text-caption text-accent outline-none hover:bg-accent-soft focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11 [@media(hover:none)]:px-2.5"
                  >
                    批注此节
                  </button>
                </li>
              );
            })}
          </ol>
        </nav>
      )}

      {text.length <= MARKDOWN_RENDER_MAX_CHARS ? (
        <div
          ref={docBodyRef}
          className={cn("flex-1 text-body", compact ? "px-4 py-3" : "px-5 py-4")}
          data-testid="output-preview-markdown"
        >
          <Markdown readOnly signMedia autoDetectCode={false}>
            {text}
          </Markdown>
        </div>
      ) : (
        <pre className="flex-1 overflow-auto px-4 py-3 font-mono text-caption text-fg">{text}</pre>
      )}

      <div className="wb-bottom-dock">
        {annotationDock}
        <WorkbenchBottomBar
          outline={
            analysis.headings.length > 0
              ? {
                  count: analysis.headings.length,
                  open: outlineOpen,
                  onToggle: () => setOutlineOpenOverride(!outlineOpen),
                }
              : undefined
          }
          modeToggle={
            analysis.hasSlideDividers && deck.slides.length >= 2
              ? {
                  label: "幻灯片",
                  icon: "slides",
                  onClick: () => setSlideModeOverride(true),
                  testId: "doc-switch-slides",
                }
              : undefined
          }
          trailing={fileOverflow}
          annotate={{
            label: "批注修改",
            active: annotateOpen,
            onClick: onToggleAnnotate,
          }}
        />
      </div>
    </div>
  );
}

// ── 二进制 Office 文档优雅呈现卡（PPTX / XLSX / DOCX） ──────────────────

function BinaryOfficeCard({
  path,
  name,
  meta,
  showInlineAnnotate,
  onDispatchPrompt,
  onOpenAnnotate,
}: {
  path: string;
  name: string;
  meta: DeliverableMeta;
  showInlineAnnotate: boolean;
  onDispatchPrompt: (prompt: string, label?: string) => Promise<boolean>;
  onOpenAnnotate: () => void;
}) {
  const isContainerFile = path.startsWith("/");
  const { state: dlState, start: startDownload } = useSignedDownload(isContainerFile ? path : null, name);
  const Icon =
    meta.format === "pptx" ? Presentation : meta.format === "excel" ? FileSpreadsheet : FileText;

  const ctaLabel =
    meta.format === "pptx"
      ? "让助手导出预览图 / 转 Markdown 大纲"
      : meta.format === "excel"
        ? "让助手导出 CSV 数据表在线查看"
        : "让助手转为 Markdown 长文档阅读";

  const hintText =
    meta.format === "pptx"
      ? "二进制演示文稿（.pptx / .ppt）无法在纯前端直接保真渲染排版；可下载本地打开，或一键让助手导出逐页预览图 / Markdown 幻灯片大纲。"
      : meta.format === "excel"
        ? "二进制工作簿（.xlsx / .xls）可下载用 Excel 打开，或一键让助手导出关键工作表为 CSV，在右侧直接筛选、排序与逐行批注。"
        : "二进制 Word 文档（.docx / .doc）可下载本地编辑，或一键让助手转为结构化 Markdown，在右侧按大纲章节阅读与批注。";

  return (
    <div className="wb-office-card" data-testid="deliverable-binary-office">
      <span className="wb-office-icon" aria-hidden>
        <Icon size={24} />
      </span>
      <div className="max-w-md space-y-1">
        <div className="text-section font-semibold text-fg">{name}</div>
        <div className="text-caption text-faint">
          {meta.label}
          {!path.startsWith("/api/media/") && ` · ${displayDir(path) || path}`}
        </div>
        <p className="pt-1 text-meta text-muted">{hintText}</p>
      </div>
      <div className="wb-office-actions">
        {meta.agentConvertPrompt && (
          <Button
            type="button"
            size="sm"
            variant="accent"
            data-testid="binary-office-convert"
            onClick={() => void onDispatchPrompt(meta.agentConvertPrompt as string, "已将导出预览指令填入输入框")}
          >
            <AtelierIcon name="sparkles" size={14} />
            {ctaLabel}
          </Button>
        )}
        {isContainerFile && (
          <Button
            type="button"
            size="sm"
            variant="secondary"
            disabled={dlState.phase === "downloading"}
            onClick={() => void startDownload()}
          >
            {dlState.phase === "downloading" ? <Spinner size={13} /> : <Download size={14} aria-hidden />}
            下载原文件
          </Button>
        )}
        {showInlineAnnotate && (
          <Button type="button" size="sm" variant="ghost" onClick={onOpenAnnotate}>
            <PencilLine size={14} aria-hidden />
            批注修改
          </Button>
        )}
      </div>
    </div>
  );
}

// ── PDF 论文 / 文档预览 ─────────────────────────────────────────────────

export function isIosSafariOrMobilePdfHost(
  nav: { userAgent?: string; platform?: string; maxTouchPoints?: number } | undefined =
    typeof navigator !== "undefined" ? navigator : undefined,
): boolean {
  if (!nav) return false;
  const ua = nav.userAgent ?? "";
  const isIos = /iP(ad|hone|od)/i.test(ua) || (nav.platform === "MacIntel" && (nav.maxTouchPoints ?? 0) > 1);
  if (isIos) return true;
  return /Mobile|Android/i.test(ua);
}

function PdfPreviewView({
  path,
  name,
  compact = false,
  onDispatchPrompt,
  onBackToList,
  onErrorChange,
}: {
  path: string;
  name: string;
  compact?: boolean;
  onDispatchPrompt: (prompt: string, label?: string) => Promise<boolean>;
  onBackToList?: () => void;
  onErrorChange?: (failed: boolean) => void;
}) {
  const isContainerFile = path.startsWith("/");
  const { get } = useFreshSignedUrl(isContainerFile ? path : null);
  const { state: dlState, start: startDownload } = useSignedDownload(isContainerFile ? path : null, name);
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<
    | { phase: "loading" }
    | { phase: "ready"; url: string }
    | { phase: "fallback"; reason: string; retryable?: boolean }
  >({ phase: "loading" });

  // biome-ignore lint/correctness/useExhaustiveDependencies: attempt 是重试读取触发信号
  useEffect(() => {
    if (!isContainerFile) {
      setState({ phase: "fallback", reason: "当前路径无法在线拉取 PDF，请下载后查看。" });
      onErrorChange?.(true);
      return;
    }
    const controller = new AbortController();
    let objectUrl: string | null = null;
    setState({ phase: "loading" });
    onErrorChange?.(false);
    fetchSignedCapped(get, PDF_PREVIEW_MAX_BYTES, { signal: controller.signal })
      .then((res) => {
        if (controller.signal.aborted) return;
        if (res.kind === "too-large") {
          setState({ phase: "fallback", reason: "PDF 超过 20 MB 在线预览上限，请下载查看或让助手提炼摘要。" });
          onErrorChange?.(true);
          return;
        }
        if (!looksLikePdf(res.bytes)) {
          setState({ phase: "fallback", reason: "文件内容不是标准 PDF 格式，请下载核对。" });
          onErrorChange?.(true);
          return;
        }
        objectUrl = URL.createObjectURL(new Blob([res.bytes as BlobPart], { type: "application/pdf" }));
        setState({ phase: "ready", url: objectUrl });
        onErrorChange?.(false);
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        setState({
          phase: "fallback",
          reason: "暂时无法读取该 PDF 文件（可能已被移动或删除）。",
          retryable: true,
        });
        onErrorChange?.(true);
      });
    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [get, isContainerFile, attempt, onErrorChange]);

  if (state.phase === "loading") {
    return (
      <div className="space-y-2 px-5 py-6" data-testid="deliverable-pdf-loading">
        <Skeleton className="h-3 w-1/2" />
        <Skeleton className="h-40 w-full rounded-lg" />
      </div>
    );
  }

  if (state.phase === "ready") {
    const mobilePdfHint = compact || isIosSafariOrMobilePdfHost();
    return (
      <div className="flex min-h-0 flex-1 flex-col" data-testid="deliverable-pdf">
        <div
          className="wb-pdf-toolbar"
          data-testid="deliverable-pdf-toolbar"
          data-mobile-hint={mobilePdfHint ? "true" : undefined}
        >
          <span className="min-w-0 flex-1 text-caption text-muted">
            {mobilePdfHint
              ? "移动端内嵌 PDF 可能仅显示首页，建议新窗口打开查看完整多页或下载。"
              : "内嵌 PDF 预览，支持新窗口全屏阅读或下载原文件。"}
          </span>
          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
            <a
              href={state.url}
              target="_blank"
              rel="noopener noreferrer"
              data-testid="deliverable-pdf-open"
              className={cn(
                "oc-btn-tactile inline-flex min-h-8 items-center gap-1.5 rounded-lg px-2.5 text-caption font-medium no-underline outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11",
                mobilePdfHint
                  ? "bg-primary text-primary-fg hover:opacity-90"
                  : "oc-btn-secondary-craft text-fg",
              )}
            >
              <ExternalLink size={13} aria-hidden />
              新窗口打开
            </a>
            {isContainerFile && (
              <Button
                type="button"
                size="sm"
                variant="secondary"
                disabled={dlState.phase === "downloading"}
                onClick={() => void startDownload()}
                data-testid="deliverable-pdf-download"
                className="h-8 gap-1.5 px-2.5 text-caption [@media(hover:none)]:min-h-11"
              >
                {dlState.phase === "downloading" ? <Spinner size={13} /> : <Download size={13} aria-hidden />}
                下载 PDF
              </Button>
            )}
          </div>
        </div>
        <iframe title={`${name} PDF 预览`} src={state.url} className="wb-pdf-frame" />
      </div>
    );
  }

  return (
    <div className="wb-office-card" data-testid="deliverable-pdf-fallback">
      <span className="wb-office-icon" aria-hidden>
        <FileText size={24} />
      </span>
      <div className="max-w-md space-y-1">
        <div className="text-section font-semibold text-fg">{name}</div>
        <p className="text-meta text-muted">{state.reason}</p>
      </div>
      <div className="wb-office-actions">
        {state.retryable && (
          <Button
            type="button"
            size="sm"
            variant="secondary"
            onClick={() => setAttempt((n) => n + 1)}
          >
            <RotateCw size={13} aria-hidden />
            重试读取
          </Button>
        )}
        {onBackToList && (
          <Button type="button" size="sm" variant="ghost" onClick={onBackToList}>
            <ChevronLeft size={14} aria-hidden />
            返回文件列表
          </Button>
        )}
        {!state.retryable && (
          <Button
            type="button"
            size="sm"
            variant="accent"
            onClick={() =>
              void onDispatchPrompt(
                `请阅读 \`${path}\` 并整理一份结构化 Markdown 摘要（含核心结论、关键图表/数据与方法要点），方便我在右侧文档阅读器中审阅。`,
                "已填入 PDF 提炼指令",
              )
            }
          >
            <AtelierIcon name="sparkles" size={14} />
            让助手提炼摘要
          </Button>
        )}
        {isContainerFile && !state.retryable && (
          <Button
            type="button"
            size="sm"
            variant="secondary"
            disabled={dlState.phase === "downloading"}
            onClick={() => void startDownload()}
          >
            {dlState.phase === "downloading" ? <Spinner size={13} /> : <Download size={14} aria-hidden />}
            下载 PDF
          </Button>
        )}
      </div>
    </div>
  );
}

// ── 主入口组件 ──────────────────────────────────────────────────────────

export function DeliverableRichPreview({
  path,
  name: nameProp,
  text,
  meta: metaProp,
  auth: authProp,
  onAnnotateToComposer,
  showActionBar = true,
  onBackToList,
  onPreviewError,
}: DeliverableRichPreviewProps) {
  const name = nameProp ?? baseName(path);
  const ctxAuth = useOptionalAuth();
  const effectiveAuth = authProp !== undefined ? authProp : ctxAuth;
  const viewportClass = useViewportClass();
  const isSheet = useWorkbenchSheet();
  const isCompact = isSheet || viewportClass === "compact";
  const meta = useMemo(() => {
    if (metaProp) return metaProp;
    const byPath = classifyDeliverable(path, text);
    // 项目产出等走内容寻址 URL（如 /api/media/<sha256>）没有扩展名时，用展示文件名识别格式。
    if (byPath.ext === "" && nameProp) {
      return classifyDeliverable(nameProp, text);
    }
    return byPath;
  }, [metaProp, path, nameProp, text]);
  const dispatchPrompt = usePromptDispatch(onAnnotateToComposer);

  const [annotateOpen, setAnnotateOpen] = useState(false);
  const [previewFailed, setPreviewFailed] = useState(false);
  const [nativeOfficeReady, setNativeOfficeReady] = useState(false);
  const [anchor, setAnchor] = useState<AnnotationAnchor>({ kind: "file" });
  const [excerpt, setExcerpt] = useState<string | undefined>(undefined);

  useEffect(() => {
    setNativeOfficeReady(false);
  }, [path]);

  const handlePreviewError = useCallback(
    (failed: boolean) => {
      setPreviewFailed(failed);
      if (failed) setAnnotateOpen(false);
      onPreviewError?.(failed);
    },
    [onPreviewError],
  );

  const openAnchoredAnnotate = useCallback((nextAnchor: AnnotationAnchor, nextExcerpt?: string) => {
    setAnchor(nextAnchor);
    setExcerpt(nextExcerpt);
    setAnnotateOpen(true);
  }, []);

  const toggleFileAnnotate = useCallback(() => {
    if (!annotateOpen) {
      setAnchor({ kind: "file" });
      setExcerpt(undefined);
    }
    setAnnotateOpen((v) => !v);
  }, [annotateOpen]);

  const usesBottomBar = meta.format === "markdown-slides" || meta.format === "markdown";

  const annotationComposer = annotateOpen ? (
    <AnnotationComposer
      filePath={path}
      fileName={name}
      category={meta.category}
      anchor={anchor}
      excerpt={excerpt}
      hasComposerBridge={Boolean(onAnnotateToComposer)}
      docked={usesBottomBar}
      onClearAnchor={() => {
        setAnchor({ kind: "file" });
        setExcerpt(undefined);
      }}
      onClose={() => setAnnotateOpen(false)}
      onSubmitPrompt={(prompt) => dispatchPrompt(prompt)}
    />
  ) : null;

  const renderBody = () => {
    if (meta.isBinaryOffice) {
      const binaryCard = (
        <BinaryOfficeCard
          path={path}
          name={name}
          meta={meta}
          showInlineAnnotate={!showActionBar}
          onDispatchPrompt={dispatchPrompt}
          onOpenAnnotate={() => openAnchoredAnnotate({ kind: "file" })}
        />
      );
      const canNativeOffice =
        Boolean(effectiveAuth) &&
        path.startsWith("/") &&
        !path.startsWith("/api/") &&
        OFFICE_NATIVE_EXT_RE.test(path);
      if (canNativeOffice && effectiveAuth) {
        return (
          <OfficePreviewFallbackBoundary key={path} fallback={binaryCard}>
            <Suspense
              fallback={
                <div className="space-y-3 px-5 py-6" data-testid="office-preview-loading">
                  <Skeleton className="h-3 w-1/3" />
                  <Skeleton className="h-44 w-full rounded-xl" />
                </div>
              }
            >
              <LazyOfficeRichPreview
                path={path}
                name={name}
                auth={effectiveAuth}
                compact={isCompact}
                onAnnotate={openAnchoredAnnotate}
                onNativeReady={setNativeOfficeReady}
                fileOverflow={showActionBar ? <FileOverflowMenu path={path} name={name} /> : undefined}
                annotateOpen={annotateOpen}
                onToggleFileAnnotate={toggleFileAnnotate}
                fallback={binaryCard}
              />
            </Suspense>
          </OfficePreviewFallbackBoundary>
        );
      }
      return binaryCard;
    }

    if (meta.format === "pdf") {
      return (
        <PdfPreviewView
          path={path}
          name={name}
          compact={isCompact}
          onDispatchPrompt={dispatchPrompt}
          onBackToList={onBackToList}
          onErrorChange={handlePreviewError}
        />
      );
    }

    if (meta.format === "csv" || meta.format === "tsv") {
      return (
        <SpreadsheetView
          text={text ?? ""}
          delimiter={meta.format === "tsv" ? "\t" : ","}
          onAnnotateRow={openAnchoredAnnotate}
        />
      );
    }

    if (usesBottomBar) {
      return (
        <LongDocumentView
          text={text ?? ""}
          path={path}
          compact={isCompact}
          annotateOpen={annotateOpen}
          annotationDock={annotationComposer}
          fileOverflow={showActionBar ? <FileOverflowMenu path={path} name={name} /> : undefined}
          onToggleAnnotate={toggleFileAnnotate}
          onCloseAnnotate={() => setAnnotateOpen(false)}
          onAnnotateSection={openAnchoredAnnotate}
        />
      );
    }

    // 代码 / 纯文本兜底渲染
    const bodyText = text ?? "";
    if (bodyText.length > CODE_HIGHLIGHT_MAX_CHARS) {
      return <pre className="overflow-auto px-4 py-3 font-mono text-caption text-fg">{bodyText}</pre>;
    }
    const language = meta.format === "text" ? "text" : codeLanguageOf(name);
    return (
      <div className="px-3 py-1 [&_pre]:my-2" data-testid="output-preview-source">
        <Markdown readOnly autoDetectCode={false}>
          {fenceCode(bodyText, language)}
        </Markdown>
      </div>
    );
  };

  return (
    <div
      className="wb-preview-shell"
      data-compact={isCompact ? "true" : undefined}
      data-testid="deliverable-rich-preview"
    >
      {showActionBar && !usesBottomBar && !nativeOfficeReady && (
        <UnifiedActionBar
          path={path}
          name={name}
          meta={meta}
          compact={isCompact}
          annotateOpen={annotateOpen}
          canAnnotate={!previewFailed}
          onToggleAnnotate={toggleFileAnnotate}
        />
      )}

      {!usesBottomBar && annotationComposer}

      {renderBody()}
    </div>
  );
}

export default DeliverableRichPreview;
