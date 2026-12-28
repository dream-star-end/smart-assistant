/**
 * 原文权威引用溯源侧栏抽屉（OCV5-833 · Clarvy Atelier）。
 *
 * 按需经 React.lazy 加载，对接 `GET /api/me/research/library/:docId/span/:spanId`：
 *   - 展示权威 verbatim quote（逐字不改写）、页码来源（原文页码 / 章节 / PDF 分页 / 估算）、
 *     章节路径、字符偏移与前后文邻接片段；
 *   - 诚实区分 `verifiedSource` 出版背书（DOI / arXiv / OA / 撤稿警告）与用户上传文档；
 *   - 支持一键复制原文引文与前后 Span 连续阅读。
 */
import { userFacingError } from "../../lib/userErrorView";
import * as RD from "@radix-ui/react-dialog";
import {
  AlertTriangle,
  BookOpen,
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  ExternalLink,
  FileCheck2,
  FileText,
  MapPin,
  Quote,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  X,
} from "lucide-react";
import { useEffect, useState } from "react";
import { useNarrowViewport } from "../useMdViewport";
import { useOptionalAuth } from "../useProjectScope";
import {
  type LocatedSpan,
  type SpanPageSource,
  type VerifyClaimResult,
  fetchResearchSpan,
  verifyResearchClaim,
} from "../../lib/api/wave4Api";
import type { AuthSession } from "../../lib/types";
import { cn } from "../../lib/utils";
import { Alert, Badge, Button, IconButton, Skeleton, useToast } from "../../components/ui";
import { PdfPageBboxPreview } from "./PdfPageBboxPreview";

export interface CitationTraceItem {
  docId: string;
  spanId: string;
  title?: string | null;
  quote?: string | null;
  page?: number | null;
  bbox?: [number, number, number, number] | null;
  claimText?: string | null;
  evidenceGrade?: "A" | "B";
  entailmentScore?: number | null;
  retracted?: boolean | null;
}

export type CitationSpanDrawerProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  docId: string | null;
  spanId: string | null;
  fallbackTitle?: string | null;
  fallbackQuote?: string | null;
  fallbackPage?: number | null;
  fallbackBbox?: [number, number, number, number] | null;
  /** 可选当前被核查的论断正文（传入时展示 MiniCheck 一键「核验此论断」）。 */
  claimText?: string | null;
  /** 可选证据分级（本地权威 span 默认 A 级）。 */
  evidenceGrade?: "A" | "B";
  /** 可选已有 MiniCheck 蕴含分（来自 manifest verdict）。 */
  entailmentScore?: number | null;
  /** 可选本轮/当前上下文引用列表（支持上一条/下一条连续审阅）。 */
  citations?: CitationTraceItem[];
  activeCitationIndex?: number;
  onSelectCitation?: (nextIndex: number) => void;
  auth?: AuthSession | null;
  onNavigateSpan?: (nextSpanId: string) => void;
};

export function minicheckScoreBadgeMeta(score: number): {
  tone: "success" | "warning" | "danger";
  label: string;
} {
  const pct = Math.round(Math.min(1, Math.max(0, score)) * 100);
  if (score >= 0.7) return { tone: "success", label: `MiniCheck 支持 ${pct}%` };
  if (score >= 0.3) return { tone: "warning", label: `MiniCheck 弱支持 ${pct}%` };
  return { tone: "danger", label: `MiniCheck 未支持 ${pct}%` };
}

export function formatCanonicalCitation(
  located: LocatedSpan,
  fallbackTitle?: string | null,
): string {
  const src = located.verifiedSource;
  const title = src?.title || located.title || fallbackTitle || located.docId;
  const authors =
    src && src.authors.length > 0
      ? `${src.authors
          .slice(0, 3)
          .map((a) => a.name)
          .join(", ")}${src.authors.length > 3 ? " et al." : ""}`
      : "";
  const year = src?.year ? `(${src.year})` : "";
  const venue = src?.venue ? `${src.venue}` : "";
  const pageText = `p. ${located.page}`;
  const idPart = src?.doi
    ? `DOI: ${src.doi}`
    : src?.arxivId
      ? `arXiv:${src.arxivId}`
      : `doc:${located.docId}#${located.spanId}`;
  const header = [authors, year, title, venue, pageText, idPart].filter(Boolean).join(". ");
  return `${header}\n“${located.quote}”`;
}

function clampUnit(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.min(1, Math.max(0, v));
}

function PageBboxPreview({
  page,
  bbox,
}: {
  page: number;
  bbox: [number, number, number, number];
}) {
  const x0 = clampUnit(Math.min(bbox[0], bbox[2]));
  const y0 = clampUnit(Math.min(bbox[1], bbox[3]));
  const x1 = clampUnit(Math.max(bbox[0], bbox[2]));
  const y1 = clampUnit(Math.max(bbox[1], bbox[3]));
  const pageW = 100;
  const pageH = 141;
  const rx = x0 * pageW;
  const ry = y0 * pageH;
  const rw = Math.max(2, (x1 - x0) * pageW);
  const rh = Math.max(2, (y1 - y0) * pageH);
  const pct = (n: number) => `${Math.round(n * 100)}%`;

  return (
    <section
      aria-label="原文页内坐标定位"
      data-testid="citation-bbox-preview"
      className="rounded-xl border border-border bg-bg p-3"
    >
      <div className="mb-2 flex items-center justify-between gap-2">
        <span className="text-caption font-medium text-muted">页内坐标定位预览</span>
        <span
          data-testid="citation-bbox-coords"
          className="font-mono text-micro text-faint tabular-nums"
        >
          第 {page} 页 · X {pct(x0)}–{pct(x1)} · Y {pct(y0)}–{pct(y1)}
        </span>
      </div>
      <div
        className="flex items-center justify-center rounded-lg border border-border bg-surface p-2"
        style={{ minHeight: "120px" }}
      >
        <svg
          viewBox={`0 0 ${pageW} ${pageH}`}
          role="img"
          aria-label={`第 ${page} 页引文坐标高亮区域`}
          style={{
            width: "96px",
            height: "135px",
            display: "block",
            borderRadius: "4px",
          }}
        >
          <rect
            x={0.5}
            y={0.5}
            width={pageW - 1}
            height={pageH - 1}
            rx={2}
            fill="var(--surface)"
            stroke="var(--border)"
            strokeWidth={1}
          />
          {[18, 30, 42, 54, 66, 78, 90, 102, 114, 124].map((ly) => (
            <line
              key={ly}
              x1={10}
              y1={ly}
              x2={ly === 18 ? 62 : 90}
              y2={ly}
              stroke="var(--border)"
              strokeWidth={1.2}
              strokeOpacity={0.65}
            />
          ))}
          <rect
            data-testid="citation-bbox-rect"
            x={Number(rx.toFixed(2))}
            y={Number(ry.toFixed(2))}
            width={Number(rw.toFixed(2))}
            height={Number(rh.toFixed(2))}
            rx={1.5}
            fill="var(--accent)"
            fillOpacity={0.22}
            stroke="var(--accent)"
            strokeWidth={1.4}
          />
        </svg>
      </div>
    </section>
  );
}

function pageSourceLabel(source: SpanPageSource): string {
  switch (source) {
    case "explicit":
      return "原文页码";
    case "section":
      return "章节页码";
    case "formfeed":
      return "PDF 分页";
    case "estimated":
      return "字符估算页";
  }
}

export function CitationSpanDrawer({
  open,
  onOpenChange,
  docId,
  spanId,
  fallbackTitle,
  fallbackQuote,
  fallbackPage,
  fallbackBbox,
  claimText,
  evidenceGrade,
  entailmentScore,
  citations,
  activeCitationIndex,
  onSelectCitation,
  auth: authProp,
  onNavigateSpan,
}: CitationSpanDrawerProps) {
  const ctxAuth = useOptionalAuth();
  const auth = authProp !== undefined ? authProp : ctxAuth;
  const toast = useToast();
  const narrow = useNarrowViewport();

  const [internalCitationIdx, setInternalCitationIdx] = useState<number>(activeCitationIndex ?? 0);
  useEffect(() => {
    if (typeof activeCitationIndex === "number") {
      setInternalCitationIdx(activeCitationIndex);
    }
  }, [activeCitationIndex]);

  const hasCitationList = Array.isArray(citations) && citations.length > 0;
  const boundedCitationIdx = hasCitationList
    ? Math.min(Math.max(0, activeCitationIndex ?? internalCitationIdx), citations.length - 1)
    : -1;
  const currentCitation = hasCitationList ? citations[boundedCitationIdx] : null;

  const effectiveDocId = currentCitation?.docId ?? docId;
  const baseSpanId = currentCitation?.spanId ?? spanId;
  const effectiveFallbackTitle = currentCitation?.title ?? fallbackTitle;
  const effectiveFallbackQuote = currentCitation?.quote ?? fallbackQuote;
  const effectiveFallbackPage = currentCitation?.page ?? fallbackPage;
  const effectiveFallbackBbox = currentCitation?.bbox ?? fallbackBbox;
  const effectiveClaimText = currentCitation?.claimText ?? claimText ?? null;
  const effectiveGrade: "A" | "B" = currentCitation?.evidenceGrade ?? evidenceGrade ?? "A";
  const initialEntailmentScore =
    typeof currentCitation?.entailmentScore === "number"
      ? currentCitation.entailmentScore
      : typeof entailmentScore === "number"
        ? entailmentScore
        : null;

  const [activeSpanId, setActiveSpanId] = useState<string | null>(baseSpanId);
  const [attempt, setAttempt] = useState(0);
  const [copiedMode, setCopiedMode] = useState<null | "quote" | "citation">(null);
  const [verifyState, setVerifyState] = useState<
    | { phase: "idle" }
    | { phase: "loading" }
    | { phase: "done"; result: VerifyClaimResult }
    | { phase: "error"; message: string }
  >({ phase: "idle" });
  const [state, setState] = useState<
    | { phase: "idle" }
    | { phase: "loading" }
    | { phase: "ready"; data: LocatedSpan }
    | { phase: "error"; message: string }
  >({ phase: "idle" });

  useEffect(() => {
    setActiveSpanId(effectiveDocId ? baseSpanId : null);
    setVerifyState({ phase: "idle" });
  }, [baseSpanId, effectiveDocId]);

  useEffect(() => {
    if (!open || !effectiveDocId || !activeSpanId) return;
    if (!auth) {
      setState({ phase: "error", message: "当前为离线或演示模式，无法连接原文溯源服务。" });
      return;
    }
    void attempt; // Explicit retry invalidates even the same span request.
    const controller = new AbortController();
    setState({ phase: "loading" });

    fetchResearchSpan(auth, effectiveDocId, activeSpanId, { signal: controller.signal })
      .then((data) => {
        if (controller.signal.aborted) return;
        setState({ phase: "ready", data });
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        setState({
          phase: "error",
          message: userFacingError(err, "未能加载该引用片段，请稍后重试。"),
        });
      });

    return () => controller.abort();
  }, [open, auth, effectiveDocId, activeSpanId, attempt]);

  const navigateTo = (nextSpanId: string) => {
    setActiveSpanId(nextSpanId);
    setVerifyState({ phase: "idle" });
    onNavigateSpan?.(nextSpanId);
  };

  const selectCitationAt = (nextIndex: number) => {
    if (!hasCitationList || nextIndex < 0 || nextIndex >= citations.length) return;
    setInternalCitationIdx(nextIndex);
    setVerifyState({ phase: "idle" });
    onSelectCitation?.(nextIndex);
  };

  const copyText = async (text: string, mode: "quote" | "citation", okMsg: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedMode(mode);
      toast(okMsg, "success");
      window.setTimeout(() => setCopiedMode((prev) => (prev === mode ? null : prev)), 1600);
    } catch {
      toast("复制失败，请手动选中复制", "error");
    }
  };

  const runClaimVerify = async () => {
    if (!auth || !effectiveClaimText?.trim() || !effectiveDocId || !activeSpanId) return;
    setVerifyState({ phase: "loading" });
    try {
      const result = await verifyResearchClaim(auth, {
        claim: effectiveClaimText.trim(),
        docId: effectiveDocId,
        spanId: activeSpanId,
      });
      setVerifyState({ phase: "done", result });
    } catch (err: unknown) {
      setVerifyState({
        phase: "error",
        message: userFacingError(err, "论断核验请求失败，请稍后重试。"),
      });
    }
  };

  const located = state.phase === "ready" ? state.data : null;
  const prevSpanId =
    located && located.beforeSpans.length > 0
      ? located.beforeSpans[located.beforeSpans.length - 1]!.spanId
      : located && located.spanIndex > 0
        ? `s${located.spanIndex - 1}`
        : null;
  const nextSpanId =
    located && located.afterSpans.length > 0
      ? located.afterSpans[0]!.spanId
      : located && located.spanIndex + 1 < located.totalSpans
        ? `s${located.spanIndex + 1}`
        : null;

  const headingTitle = located?.title || effectiveFallbackTitle || effectiveDocId || "原文引用溯源";
  const resolvedBbox = located?.bbox ?? effectiveFallbackBbox ?? null;
  const resolvedPage = located?.page ?? effectiveFallbackPage ?? 1;
  const activeScore =
    verifyState.phase === "done" && verifyState.result.score !== null
      ? verifyState.result.score
      : initialEntailmentScore;
  const minicheckMeta = activeScore !== null ? minicheckScoreBadgeMeta(activeScore) : null;

  return (
    <RD.Root open={open} onOpenChange={onOpenChange}>
      <RD.Portal>
        <RD.Overlay className="fixed inset-0 z-50 bg-black/35 backdrop-blur-sm data-[state=open]:oc-backdrop-in data-[state=closed]:oc-backdrop-out" />
        <RD.Content
          data-testid="citation-span-drawer"
          aria-describedby={undefined}
          className={cn(
            "oc-surface-popover fixed inset-x-0 bottom-0 top-auto z-50 flex h-[90dvh] max-h-[90dvh] w-full flex-col overflow-hidden rounded-t-2xl border-t border-border bg-surface text-fg shadow-float outline-none",
            "pt-[env(safe-area-inset-top,0px)] pb-[env(safe-area-inset-bottom,0px)]",
            "sm:inset-y-0 sm:left-auto sm:right-0 sm:top-0 sm:h-full sm:max-h-none sm:w-full sm:max-w-lg sm:rounded-none sm:border-l sm:border-t-0",
            narrow ? "oc-sheet-in-bottom" : "oc-sheet-in-right",
          )}
        >
          {/* 顶部装饰线 */}
          <div aria-hidden className="h-0.5 w-full shrink-0 bg-grad-cta" />

          {/* 移动端底部抽屉拖拽微条 */}
          <div aria-hidden className="flex justify-center bg-surface pt-2 pb-0.5 sm:hidden">
            <span className="h-1 w-9 rounded-full bg-border-strong/70" />
          </div>

          {/* Header */}
          <div className="flex items-start gap-3 border-b border-border px-4 py-3.5">
            <span className="oc-icon-badge oc-icon-badge-accent mt-0.5 size-9 shrink-0 rounded-xl" aria-hidden>
              <BookOpen size={17} strokeWidth={1.75} />
            </span>
            <div className="min-w-0 flex-1">
              <RD.Title className="line-clamp-2 text-section font-semibold leading-snug text-fg">
                {headingTitle}
              </RD.Title>
              <div className="mt-1 flex flex-wrap items-center gap-1.5 text-caption text-faint">
                {effectiveDocId && <span className="font-mono">{effectiveDocId}</span>}
                {activeSpanId && (
                  <>
                    <span aria-hidden>·</span>
                    <span className="font-mono text-accent">{activeSpanId}</span>
                  </>
                )}
              </div>
            </div>
            <IconButton
              aria-label="关闭引用溯源抽屉"
              size="sm"
              shape="square"
              onClick={() => onOpenChange(false)}
              className="shrink-0"
            >
              <X size={16} />
            </IconButton>
          </div>

          {/* 本轮引用连续审阅导航条 */}
          {hasCitationList && citations.length > 1 && (
            <div
              data-testid="citation-review-nav"
              className="flex items-center justify-between gap-2 border-b border-border bg-bg px-4 py-2"
            >
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={boundedCitationIdx <= 0}
                data-testid="citation-item-prev"
                onClick={() => selectCitationAt(boundedCitationIdx - 1)}
                className="h-7 px-2 text-caption"
              >
                <ChevronLeft size={13} aria-hidden />
                上一条引用
              </Button>
              <span
                data-testid="citation-item-counter"
                className="font-mono text-caption text-muted tabular-nums"
              >
                引用 {boundedCitationIdx + 1} / {citations.length}
              </span>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={boundedCitationIdx >= citations.length - 1}
                data-testid="citation-item-next"
                onClick={() => selectCitationAt(boundedCitationIdx + 1)}
                className="h-7 px-2 text-caption"
              >
                下一条引用
                <ChevronRight size={13} aria-hidden />
              </Button>
            </div>
          )}

          {/* Body */}
          <div className="flex-1 space-y-4 overflow-y-auto px-4 py-4">
            {state.phase === "loading" && (
              <div className="space-y-3" data-testid="citation-span-loading">
                <div className="flex gap-2">
                  <Skeleton className="h-6 w-20 rounded-full" />
                  <Skeleton className="h-6 w-28 rounded-full" />
                </div>
                <Skeleton className="h-16 w-full rounded-xl" />
                <Skeleton className="h-28 w-full rounded-xl" />
                <Skeleton className="h-16 w-full rounded-xl" />
              </div>
            )}

            {state.phase === "error" && (
              <div className="space-y-3" data-testid="citation-span-error">
                <Alert
                  tone="danger"
                  action={
                    auth ? (
                      <Button size="sm" variant="secondary" onClick={() => setAttempt((n) => n + 1)}>
                        <RefreshCw size={12} aria-hidden />
                        重试
                      </Button>
                    ) : undefined
                  }
                >
                  {state.message}
                </Alert>
                {effectiveFallbackQuote && (
                  <div className="rounded-xl border border-border bg-bg p-3.5">
                    <div className="mb-1.5 text-caption font-medium text-muted">报告内已记录的引用片段</div>
                    <blockquote className="border-l-2 border-accent pl-3 text-body leading-relaxed text-fg">
                      “{effectiveFallbackQuote}”
                    </blockquote>
                  </div>
                )}
              </div>
            )}

            {located && (
              <div className="space-y-4" data-testid="citation-span-content">
                {/* 出版身份 / 证据分级 / MiniCheck 核验状态 */}
                <div className="rounded-xl border border-border bg-bg p-3">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Badge
                      tone={effectiveGrade === "A" ? "success" : "neutral"}
                      size="sm"
                      data-testid="citation-grade-badge"
                    >
                      <MapPin size={11} aria-hidden />
                      {effectiveGrade === "A" ? "A 级原文坐标锚定" : "B 级题录摘要"}
                    </Badge>
                    {located.verifiedSource ? (
                      <Badge tone="success" size="sm" data-testid="citation-verified-badge">
                        <ShieldCheck size={11} aria-hidden />
                        权威出版源已验证
                      </Badge>
                    ) : (
                      <Badge tone="neutral" size="sm" data-testid="citation-uploaded-badge">
                        <FileText size={11} aria-hidden />
                        用户上传文档
                      </Badge>
                    )}
                    <Badge tone="accent" size="sm" data-testid="citation-page-badge">
                      第 {located.page} 页 · {pageSourceLabel(located.pageSource)}
                    </Badge>
                    <Badge tone="neutral" size="sm" className="font-mono tabular-nums">
                      片段 {located.spanIndex + 1} / {located.totalSpans}
                    </Badge>
                    {minicheckMeta && (
                      <Badge tone={minicheckMeta.tone} size="sm" data-testid="citation-minicheck-badge">
                        <FileCheck2 size={11} aria-hidden />
                        {minicheckMeta.label}
                      </Badge>
                    )}
                    {verifyState.phase === "done" && verifyState.result.verdict === "unavailable" && (
                      <Badge tone="neutral" size="sm" data-testid="citation-minicheck-badge">
                        MiniCheck 未启用
                      </Badge>
                    )}
                  </div>

                  {located.verifiedSource && (
                    <div className="mt-2 space-y-1 text-caption text-muted">
                      {located.verifiedSource.authors.length > 0 && (
                        <div>
                          {located.verifiedSource.authors
                            .map((a) => a.name)
                            .slice(0, 5)
                            .join(", ")}
                          {located.verifiedSource.authors.length > 5 ? " 等" : ""}
                          {located.verifiedSource.year ? ` (${located.verifiedSource.year})` : ""}
                          {located.verifiedSource.venue ? ` · ${located.verifiedSource.venue}` : ""}
                        </div>
                      )}
                      <div className="flex flex-wrap items-center gap-2">
                        {located.verifiedSource.doi && (
                          <a
                            href={`https://doi.org/${encodeURIComponent(located.verifiedSource.doi)}`}
                            target="_blank"
                            rel="noreferrer"
                            className="inline-flex items-center gap-1 font-mono text-accent hover:underline"
                          >
                            DOI: {located.verifiedSource.doi}
                            <ExternalLink size={10} aria-hidden />
                          </a>
                        )}
                        {located.verifiedSource.arxivId && (
                          <a
                            href={`https://arxiv.org/abs/${encodeURIComponent(located.verifiedSource.arxivId)}`}
                            target="_blank"
                            rel="noreferrer"
                            className="inline-flex items-center gap-1 font-mono text-accent hover:underline"
                          >
                            arXiv: {located.verifiedSource.arxivId}
                            <ExternalLink size={10} aria-hidden />
                          </a>
                        )}
                        {located.verifiedSource.oa?.isOA && located.verifiedSource.oa.url && (
                          <a
                            href={located.verifiedSource.oa.url}
                            target="_blank"
                            rel="noreferrer"
                            className="inline-flex items-center gap-1 text-success hover:underline"
                          >
                            开放获取全文
                            <ExternalLink size={10} aria-hidden />
                          </a>
                        )}
                      </div>
                    </div>
                  )}

                  {located.verifiedSource?.retracted === true && (
                    <div className="mt-2">
                      <Alert tone="danger">
                        <span className="inline-flex items-center gap-1.5">
                          <AlertTriangle size={13} aria-hidden />
                          该文献已被撤稿，请谨慎核查其引用结论。
                        </span>
                      </Alert>
                    </div>
                  )}

                  {located.sectionPath.length > 0 && (
                    <div className="mt-2 text-caption text-faint">
                      章节路径：{located.sectionPath.join(" / ")}
                    </div>
                  )}
                </div>

                {/* 论断语境 + MiniCheck 一键蕴含核验传感器 */}
                {effectiveClaimText && (
                  <section
                    aria-label="论断语义核验"
                    data-testid="citation-claim-verify-panel"
                    className="rounded-xl border border-border bg-bg p-3"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        <div className="text-caption font-medium text-faint">关联论断</div>
                        <p className="mt-1 text-meta leading-relaxed text-fg">{effectiveClaimText}</p>
                      </div>
                      <Button
                        type="button"
                        size="sm"
                        variant="secondary"
                        disabled={!auth || verifyState.phase === "loading"}
                        data-testid="citation-verify-claim-btn"
                        onClick={() => void runClaimVerify()}
                        className="shrink-0 text-caption"
                      >
                        <Sparkles size={12} aria-hidden />
                        {verifyState.phase === "loading" ? "核验中…" : "核验此论断"}
                      </Button>
                    </div>
                    {verifyState.phase === "done" && (
                      <div
                        data-testid="citation-minicheck-result"
                        className="mt-2.5 rounded-lg border border-border bg-surface px-3 py-2 text-caption text-muted"
                      >
                        {verifyState.result.explanation}
                      </div>
                    )}
                    {verifyState.phase === "error" && (
                      <div
                        data-testid="citation-minicheck-error"
                        className="mt-2.5 text-caption text-danger"
                      >
                        {verifyState.message}
                      </div>
                    )}
                  </section>
                )}

                {/* 真实 PDF 原文页 + 归一化 bbox 高亮联动（无 PDF 或失败时无缝降级 PageBboxPreview） */}
                {(located.pdfAvailable || resolvedBbox) && effectiveDocId && (
                  <PdfPageBboxPreview
                    auth={auth}
                    docId={effectiveDocId}
                    page={resolvedPage}
                    bbox={resolvedBbox}
                    pdfAvailable={located.pdfAvailable}
                    fallback={
                      resolvedBbox ? <PageBboxPreview page={resolvedPage} bbox={resolvedBbox} /> : null
                    }
                  />
                )}

                {/* 前文片段 */}
                {located.contextBefore && (
                  <section aria-label="前文片段" className="space-y-1.5" data-testid="citation-context-before">
                    <div className="text-caption font-medium text-faint">上文语境</div>
                    <p className="whitespace-pre-wrap rounded-xl border border-border bg-bg px-3.5 py-2.5 text-meta leading-relaxed text-muted">
                      {located.contextBefore}
                    </p>
                  </section>
                )}

                {/* 核心权威逐字引文 */}
                <section
                  aria-label="原文逐字引文"
                  data-testid="citation-verbatim-quote"
                  className="oc-surface-card rounded-2xl border border-accent bg-accent-soft p-4 shadow-soft"
                >
                  <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1.5 text-caption font-semibold text-accent">
                      <Quote size={13} aria-hidden />
                      原文权威逐字片段
                    </span>
                    <div className="flex items-center gap-1">
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        data-testid="citation-copy-formatted"
                        onClick={() =>
                          void copyText(
                            formatCanonicalCitation(located, effectiveFallbackTitle),
                            "citation",
                            "已复制规范引文（含页码与逐字摘录）",
                          )
                        }
                        className="h-7 px-2 text-caption"
                      >
                        {copiedMode === "citation" ? (
                          <Check size={12} className="oc-check-pop text-success" />
                        ) : (
                          <Copy size={12} />
                        )}
                        {copiedMode === "citation" ? "已复制引文" : "复制规范引文"}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        onClick={() => void copyText(located.quote, "quote", "已复制原文逐字引文")}
                        className="h-7 px-2 text-caption"
                      >
                        {copiedMode === "quote" ? (
                          <Check size={12} className="oc-check-pop text-success" />
                        ) : (
                          <Copy size={12} />
                        )}
                        {copiedMode === "quote" ? "已复制" : "复制原文"}
                      </Button>
                    </div>
                  </div>
                  <blockquote className="whitespace-pre-wrap border-l-2 border-accent pl-3 text-body leading-relaxed text-fg">
                    {located.quote}
                  </blockquote>
                  <div className="mt-2 flex items-center justify-between text-micro font-mono text-faint tabular-nums">
                    <span>span: {located.spanId}</span>
                    <span>
                      chars [{located.charStart}–{located.charEnd}]
                    </span>
                  </div>
                </section>

                {/* 后文片段 */}
                {located.contextAfter && (
                  <section aria-label="后文片段" className="space-y-1.5" data-testid="citation-context-after">
                    <div className="text-caption font-medium text-faint">下文语境</div>
                    <p className="whitespace-pre-wrap rounded-xl border border-border bg-bg px-3.5 py-2.5 text-meta leading-relaxed text-muted">
                      {located.contextAfter}
                    </p>
                  </section>
                )}
              </div>
            )}
          </div>

          {/* 底部连续阅读导航栏 */}
          {located && (
            <div className="flex items-center justify-between gap-2 border-t border-border bg-surface px-4 py-2.5">
              <Button
                type="button"
                size="sm"
                variant="secondary"
                disabled={!prevSpanId}
                data-testid="citation-span-prev"
                onClick={() => prevSpanId && navigateTo(prevSpanId)}
                className="oc-spring-press [@media(hover:none)]:min-h-11"
              >
                <ChevronLeft size={14} aria-hidden />
                上一段
              </Button>
              <span className="font-mono text-caption text-faint tabular-nums">
                {located.spanIndex + 1} / {located.totalSpans}
              </span>
              <Button
                type="button"
                size="sm"
                variant="secondary"
                disabled={!nextSpanId}
                data-testid="citation-span-next"
                onClick={() => nextSpanId && navigateTo(nextSpanId)}
                className="oc-spring-press [@media(hover:none)]:min-h-11"
              >
                下一段
                <ChevronRight size={14} aria-hidden />
              </Button>
            </div>
          )}
        </RD.Content>
      </RD.Portal>
    </RD.Root>
  );
}

export default CitationSpanDrawer;
