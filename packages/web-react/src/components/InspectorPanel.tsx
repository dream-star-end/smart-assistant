/**
 * InspectorPanel —— 详情面板(右侧第三栏,OCV5-370 / OCV5-844)。
 *
 * 顶栏聚焦高价值交付面，数据全部来自会话自己的消息(不打后端):
 *   - 产出:会话里按轮汇总的文件/预览/媒体/改动与参考来源。
 *   - 浏览器:有浏览器操作或云端实时浏览器时出现。
 *   - 计划:会话里最近一份 TodoWrite / plan(只读;没有计划时不出这个分区)。
 *   - 单步全文下钻(StepDetail):不再作为顶栏常驻「过程」Tab，仅在从工具卡「查看全文」、
 *     产出改动「查看这一步」或浏览器操作记录「详情」点入具体步骤时按需展示(支持复制、
 *     >1 MiB 水合、K/J / ←/→ 翻步、运行中跟随最新)，点「返回产出 / 返回浏览器」退出。
 *
 * 布局接入(App.tsx):宽屏(≥1100px)是与 Sidebar | main 并列的内联 <aside>,可拖宽、
 * 宽度与开合记住;更窄的视口不挤三列,复用 Sheet 贴底抽屉呈现同一 InspectorPanelContent。
 *
 * 数据:消息对象由 ChatSocket 就地 mutate,App 随 version 重渲时面板自然读到最新流式内容。
 * 状态徽标与卡片共用 {@link resolveToolStatus}(T-05):卡片「受阻/未成功」面板就不会是「完成/已结束」。
 */
import {
  ArrowDownToLine,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronUp,
  Code2,
  Copy,
  Inbox,
  Maximize2,
  Minimize2,
  PanelRightOpen,
  Table2,
  Terminal,
  WrapText,
  X,
} from "lucide-react";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  memo,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  DETAIL_PANE_WIDTH,
  InspectorStopTurnContext,
  PANE_TAB_STORAGE_KEY,
  computeDynamicPaneMaxWidth,
  formatTableAsTsv,
  measureDesktopSidebarWidth,
  publishSessionWorkbenchProjection,
  subscribeWorkbenchProjection,
  hasSessionWorkbenchContent,
  type DeferredPayloadLoader,
  type PaneRequest,
  type PaneTab,
  type PrimaryPaneTab,
  type TargetOutputRequest,
  type WorkbenchProjection,
} from "../lib/chat/inspectorState";
export {
  DETAIL_PANE_WIDTH,
  PANE_OPEN_STORAGE_KEY,
  PANE_TAB_STORAGE_KEY,
  computeDynamicPaneMaxWidth,
  measureDesktopSidebarWidth,
  paneRequestForSession,
  readDetailPaneOpen,
  writeDetailPaneOpen,
  type DeferredPayloadLoader,
  type LiveBrowserHandoffRequest,
  type PaneRequest,
  type PaneTab,
  type PrimaryPaneTab,
  type TargetOutputRequest,
  type WorkbenchProjection,
} from "../lib/chat/inspectorState";
import { subscribeResizableWidth } from "../hooks/useResizableWidth";
import { SIDEBAR_WIDTH_STORAGE_KEY } from "../hooks/useSidebarWidth";
import type { ChatMessage, ChatSession } from "../lib/chat/model";
import { selectTurnActivitySnapshot } from "../lib/chat/turnLifecycle";
import type { AuthSession } from "../lib/types";
import { cn } from "../lib/utils";
import { extractLatestTodos } from "../lib/chat/todoExtract";
import {
  FullToolBody, OutputsFallback, PlanView, StepHeader, idOf, isEditableTarget, primaryTabLabel,
  readStoredTab, readStoredTabPreference, sameMessage, targetOutputFromRequest, toPrimaryTab, writeStoredTab,
} from "./chat/paneParts";
export { inspectorCopyText } from "./chat/paneParts";
import { collectWorkTurns, turnIndexOf } from "./chat/workTurns";
import { findTurnIndexForPath } from "./chat/workbench";
import { isBrowserStepMessage } from "../lib/chat/tool/browserDetect";
import { useChatInteraction } from "../lib/chat/tool/context";
import { latestBrowserLink } from "../lib/chat/browserIntent";
import { collectPaneSteps } from "./chat/workPane";
import { type ToolLike, normalizeToolForDisplay } from "../lib/chat/tool/format";
import { resolveToolStatus } from "../lib/chat/tool/status";
import { IconButton, Spinner, StatusPill, Tabs, useToast } from "./ui";
import { createRetryableLazy } from "./ui/retryableLazy";
import { LazyBoundary } from "./ChunkErrorBoundary";
import { SolarIcon } from "./ui/SolarIcons";
import { AtelierLazyIcon } from "./ui/AtelierLazyIcons";
import { WorkbenchSheetContext } from "./chat/WorkbenchBottomBar";
import "./ui/workbenchPreview.css";

// 产出页(含主产物渲染)只在面板打开且停在产出时才需要:懒加载,不进首屏(first-screen-budget)。
const OutputsView = createRetryableLazy(() => import("./chat/OutputsView").then((m) => ({ default: m.OutputsView })));
const BrowserView = createRetryableLazy(() => import("./chat/BrowserView").then((m) => ({ default: m.BrowserView })));

function countMarker(text: string, needle: string): number {
  let count = 0;
  let pos = text.indexOf(needle);
  while (pos !== -1) {
    count += 1;
    pos = text.indexOf(needle, pos + needle.length);
  }
  return count;
}

/**
 * Lightweight structural fingerprint for InspectorPanel memos.
 * Plain streaming assistant prose deltas leave steps/todos/userLink/turns fingerprints
 * unchanged so open InspectorPanel avoids O(N) full scans on every streamed token.
 */
export function computeInspectorFingerprints(messages: readonly ChatMessage[], running: boolean) {
  let stepsKey = "";
  let todosKey = "";
  let userLinkKey = "";
  let turnsExtra = "";
  const len = messages.length;
  for (let i = 0; i < len; i += 1) {
    const m = messages[i];
    if (!m) continue;
    if (m.role === "user") {
      if (m.status === "queued") continue;
      const u = `${m.id}:${m.text?.length ?? 0}`;
      stepsKey += `u(${u})`;
      userLinkKey = u;
    } else if (m.role === "tool") {
      const inputLen =
        typeof m.inputJson === "string"
          ? m.inputJson.length
          : m.inputJson && typeof m.inputJson === "object"
            ? Object.keys(m.inputJson as Record<string, unknown>).length
            : 0;
      const t = `${m.id}:${m.toolName ?? ""}:${m._completed ? 1 : 0}:${m.error ? 1 : 0}:${m._payloadDeferred ? 1 : 0}:${m.output?.length ?? 0}:${m.partialJson?.length ?? 0}:${inputLen}:${m.status ?? ""}`;
      stepsKey += `t(${t})`;
      if (m.toolName === "TodoWrite") {
        todosKey += `tw(${t})`;
      }
    } else if (m.role === "plan") {
      const planSteps = Array.isArray(m.steps) ? m.steps : null;
      const stepsLen = planSteps ? planSteps.length : 0;
      let statusHash = "";
      if (planSteps) {
        for (let j = 0; j < stepsLen; j += 1) {
          const s = planSteps[j] as { status?: string; step?: string; text?: string } | undefined;
          statusHash += `${s?.status ?? ""}:${(s?.step ?? s?.text ?? "").length},`;
        }
      }
      todosKey += `p(${m.id}:${stepsLen}:${statusHash})`;
      turnsExtra += `p(${m.id}:${stepsLen})`;
    } else if (m.role === "assistant") {
      const isLiveTail = running && i === len - 1 && !m._completed && !m._errorCode;
      if (isLiveTail) {
        const text = m.text ?? "";
        const mediaLen = m._media?.length ?? 0;
        const markers =
          countMarker(text, "http://") +
          countMarker(text, "https://") +
          countMarker(text, "![") +
          countMarker(text, "/workspace/");
        turnsExtra += `al(${m.id}:${mediaLen}:${markers})`;
      } else {
        turnsExtra += `a(${m.id}:${m._completed ? 1 : 0}:${m._errorCode ?? ""}:${m._media?.length ?? 0}:${m.text?.length ?? 0})`;
      }
    }
  }
  return {
    stepsKey,
    todosKey,
    userLinkKey,
    turnsKey: `${stepsKey}|${turnsExtra}`,
  };
}

type Hydrated = { message: ToolLike; state: "ready" | "loading" | "failed"; retry: () => void };

function pickRecord(records: ChatMessage[] | null, locator: ChatMessage): ChatMessage | null {
  if (!records || records.length === 0) return null;
  return records.find((r) => r.id === locator.id) ?? records.find((r) => r.role === "tool") ?? null;
}

function peekRecord(m: ChatMessage, loader?: DeferredPayloadLoader): ChatMessage | null {
  const tapeId = m._turnTapeId;
  const ordinal = m._recordOrdinal;
  if (!m.id || !loader?.peek || typeof tapeId !== "string" || typeof ordinal !== "number") return null;
  return pickRecord(loader.peek(tapeId, ordinal, expectedOf(m)), m);
}

function expectedOf(m: ChatMessage) {
  return { recordId: m.id, role: m.role, ...(m._payloadSha256 ? { contentSha256: m._payloadSha256 } : {}) };
}

/** 可按需取正文的 tool 定位桩的身份键(tape + 序号 + id);取不了的返回 null。 */
function toolLocatorKey(m: ChatMessage): string | null {
  if (m._payloadDeferred !== true || m.role !== "tool" || !m.id) return null;
  if (typeof m._turnTapeId !== "string" || typeof m._recordOrdinal !== "number") return null;
  return `${m._turnTapeId}:${m._recordOrdinal}:${m.id}`;
}

/** 定位桩 → 完整工具消息(先 peek 页面缓存,没有再取);不是定位桩原样返回。 */
function useHydratedTool(message: ToolLike, loader?: DeferredPayloadLoader): Hydrated {
  const m = message as ChatMessage;
  const deferred = m._payloadDeferred === true;
  const tapeId = m._turnTapeId;
  const ordinal = m._recordOrdinal;
  const expected = deferred && m.id ? expectedOf(m) : null;
  const canLoad = !!expected && typeof tapeId === "string" && typeof ordinal === "number";
  const [loaded, setLoaded] = useState<{ key: string; record: ChatMessage | null } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const key = canLoad ? `${tapeId}:${ordinal}:${m.id}` : "";
  const peeked = deferred ? peekRecord(m, loader) : null;
  const hasPeek = !!peeked;
  // biome-ignore lint/correctness/useExhaustiveDependencies: key 已覆盖 tapeId / ordinal / id;attempt 是「重试」信号
  useEffect(() => {
    if (!canLoad || hasPeek || !loader?.fetch || !expected) return;
    const controller = new AbortController();
    loader
      .fetch(tapeId, ordinal, expected, controller.signal)
      .then((records) => {
        if (!controller.signal.aborted) setLoaded({ key, record: pickRecord(records, m) });
      })
      .catch(() => {
        if (!controller.signal.aborted) setLoaded({ key, record: null });
      });
    return () => controller.abort();
  }, [key, attempt, hasPeek]);
  const retry = () => {
    setLoaded(null);
    setAttempt((n) => n + 1);
  };
  if (!deferred) return { message, state: "ready", retry };
  const record = peeked ?? (loaded?.key === key ? loaded.record : undefined);
  if (record) return { message: record, state: "ready", retry };
  if (!canLoad || !loader?.fetch || record === null) return { message, state: "failed", retry };
  return { message, state: "loading", retry };
}

function DeferredNotice({ hydrated }: { hydrated: Hydrated }) {
  if (hydrated.state === "loading") {
    return (
      <div className="flex items-center gap-2 py-2 text-meta text-muted" data-testid="pane-deferred-loading">
        <Spinner size={13} className="text-accent" />
        正在加载这一步的完整内容…
      </div>
    );
  }
  return (
    <div className="flex items-center gap-2 py-2 text-meta text-muted" data-testid="pane-deferred-failed">
      这一步的内容较大，没能加载出来。
      <button
        type="button"
        className="rounded text-accent outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
        onClick={hydrated.retry}
      >
        重新加载
      </button>
    </div>
  );
}

const navButtonClass =
  "oc-mobile-target oc-btn-tactile oc-spring-press inline-flex min-h-8 items-center gap-1 rounded-md px-2 text-meta font-medium text-muted outline-none transition-colors hover:bg-hover hover:text-fg focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11";


function StepDetail({
  message: rawMessage,
  loader,
  index,
  total,
  following,
  showLatest,
  backLabel,
  onBack,
  onPrev,
  onNext,
  onLatest,
}: {
  message: ToolLike;
  loader?: DeferredPayloadLoader;
  index: number;
  total: number;
  following: boolean;
  showLatest: boolean;
  backLabel: string;
  onBack: () => void;
  onPrev: () => void;
  onNext: () => void;
  onLatest: () => void;
}) {
  const inList = index >= 0;
  const hydrated = useHydratedTool(rawMessage, loader);
  const message = hydrated.message;
  return (
    <>
      <div className="flex shrink-0 items-center gap-1.5 border-b border-border bg-surface px-3 py-1.5" data-testid="pane-stepper">
        <button
          type="button"
          className={navButtonClass}
          onClick={onBack}
          title={`返回${backLabel} (Esc)`}
          data-testid="pane-step-back"
        >
          <ChevronLeft size={14} strokeWidth={1.65} aria-hidden />
          返回{backLabel}
        </button>
        <span className="flex-1" />
        {following ? (
          <span
            data-testid="pane-following"
            className="inline-flex items-center gap-1.5 rounded-full border border-accent/25 bg-accent-soft px-2.5 py-0.5 text-caption font-medium text-accent"
          >
            <StatusPill status="running" decorative className="oc-alive-dot" />
            跟随中
          </span>
        ) : showLatest ? (
          <button type="button" className={navButtonClass} onClick={onLatest} data-testid="pane-latest">
            <ArrowDownToLine size={13} strokeWidth={1.65} aria-hidden />
            回到最新
          </button>
        ) : null}
        {inList && (
          <div className="oc-surface-recessed inline-flex items-center gap-0.5 rounded-lg p-0.5">
            <span className="px-2 text-caption font-medium tabular-nums text-muted" data-testid="pane-step-counter">
              {index + 1} / {total}
            </span>
            <IconButton
              size="sm"
              shape="square"
              aria-label="上一步"
              title="上一步 (K / ←)"
              disabled={index <= 0}
              onClick={onPrev}
            >
              <ChevronUp size={15} strokeWidth={1.65} />
            </IconButton>
            <IconButton
              size="sm"
              shape="square"
              aria-label="下一步"
              title="下一步 (J / →)"
              disabled={index >= total - 1}
              onClick={onNext}
            >
              <ChevronDown size={15} strokeWidth={1.65} />
            </IconButton>
          </div>
        )}
      </div>
      <StepHeader message={message} />
      <div
        className="min-h-0 flex-1 overflow-y-auto px-4 py-3 [overflow-wrap:anywhere] [&>*:first-child]:mt-0"
        data-testid="pane-step-body"
      >
        {hydrated.state === "ready" ? (
          <FullToolBody display={normalizeToolForDisplay(message)} />
        ) : (
          <DeferredNotice hydrated={hydrated} />
        )}
      </div>
    </>
  );
}

type HljsCommonApi = {
  getLanguage(name: string): unknown;
  highlight(code: string, options: { language: string; ignoreIllegals?: boolean }): { value: string };
};

let projectionHljs: HljsCommonApi | null = null;
let projectionHljsLoading = false;
const projectionHljsListeners = new Set<() => void>();

const PROJECTION_LANG_ALIAS: Record<string, string> = {
  ts: "typescript",
  tsx: "typescript",
  mts: "typescript",
  cts: "typescript",
  js: "javascript",
  jsx: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  py: "python",
  rb: "ruby",
  rs: "rust",
  sh: "bash",
  zsh: "bash",
  shell: "bash",
  console: "bash",
  yml: "yaml",
  md: "markdown",
  html: "xml",
  htm: "xml",
  svg: "xml",
  cs: "csharp",
  kt: "kotlin",
  cc: "cpp",
  hpp: "cpp",
  h: "c",
};

const PROJECTION_MAX_HIGHLIGHT_CHARS = 60_000;
const PROJECTION_CODE_WRAP_KEY = "oc_v5_code_wrap";

function normalizeProjectionLanguage(lang?: string): string | null {
  if (!lang) return null;
  const cleaned = lang.trim().toLowerCase();
  if (!cleaned || cleaned === "text" || cleaned === "plaintext" || cleaned === "code") return null;
  return PROJECTION_LANG_ALIAS[cleaned] ?? cleaned;
}

function loadProjectionHljs(): void {
  if (projectionHljs || projectionHljsLoading) return;
  projectionHljsLoading = true;
  void import("highlight.js/lib/common")
    .then((mod) => {
      projectionHljs = mod.default as unknown as HljsCommonApi;
      for (const listener of projectionHljsListeners) listener();
    })
    .catch(() => {
      /* graceful plaintext fallback */
    });
}

function useProjectionHighlightedHtml(code: string, language?: string): string | null {
  const normalized = normalizeProjectionLanguage(language);
  const [hljsTick, setTick] = useState(0);
  useEffect(() => {
    if (!normalized || projectionHljs || code.length > PROJECTION_MAX_HIGHLIGHT_CHARS) return;
    const listener = () => setTick((v) => v + 1);
    projectionHljsListeners.add(listener);
    loadProjectionHljs();
    return () => {
      projectionHljsListeners.delete(listener);
    };
  }, [normalized, code.length]);

  return useMemo(() => {
    void hljsTick;
    if (!normalized || !projectionHljs || code.length > PROJECTION_MAX_HIGHLIGHT_CHARS) return null;
    try {
      if (!projectionHljs.getLanguage(normalized)) return null;
      return projectionHljs.highlight(code, { language: normalized, ignoreIllegals: true }).value;
    } catch {
      return null;
    }
  }, [code, normalized, hljsTick]);
}

function WorkbenchProjectionView({
  projection,
  backLabel,
  onDismiss,
}: {
  projection: WorkbenchProjection;
  backLabel: string;
  onDismiss: () => void;
}) {
  const toast = useToast();
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<number | null>(null);
  const [wrap, setWrap] = useState(() => {
    try {
      return localStorage.getItem(PROJECTION_CODE_WRAP_KEY) === "1";
    } catch {
      return false;
    }
  });
  const [filter, setFilter] = useState("");

  useEffect(() => {
    setFilter("");
    setCopied(false);
  }, [projection.nonce]);

  useEffect(
    () => () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    },
    [],
  );

  const codeText = projection.kind === "code" ? projection.code : "";
  const codeLang = projection.kind === "code" ? projection.language : undefined;
  const highlightedHtml = useProjectionHighlightedHtml(codeText, codeLang);

  const copyPayload = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        setCopied(false);
      }, 1500);
    } catch {
      toast("复制失败，请手动选中文本复制", "error");
    }
  };

  if (projection.kind === "code") {
    const isShell = /^(?:sh|bash|zsh|shell|console|terminal|powershell|cmd)$/i.test(projection.language || "");
    const LangIcon = isShell ? Terminal : Code2;
    const lineCount = Math.max(1, projection.lineCount || projection.code.split("\n").length);
    const showLineNumbers = !wrap && lineCount > 1 && lineCount <= 2000;
    return (
      <div className="wb-projection-shell" data-testid="workbench-projection-code">
        <div className="wb-action-bar">
          <div className="wb-action-meta">
            <button
              type="button"
              onClick={onDismiss}
              data-testid="projection-back"
              className="inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-1 text-caption font-medium text-muted transition-colors hover:bg-hover hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <ChevronLeft size={14} strokeWidth={1.75} aria-hidden />
              <span>返回{backLabel}</span>
            </button>
            <span className="h-3.5 w-px shrink-0 bg-border" aria-hidden />
            <span className="inline-flex min-w-0 items-center gap-1.5 font-mono text-caption font-medium text-fg">
              <LangIcon size={13} strokeWidth={1.7} aria-hidden className="shrink-0 text-muted" />
              <span className="truncate">{projection.title || projection.language || "code"}</span>
            </span>
            <span className="shrink-0 font-mono text-micro tabular-nums text-faint">
              {lineCount} 行
            </span>
          </div>
          <div className="wb-action-controls">
            <button
              type="button"
              onClick={() =>
                setWrap((prev) => {
                  const next = !prev;
                  try {
                    localStorage.setItem(PROJECTION_CODE_WRAP_KEY, next ? "1" : "0");
                  } catch {
                    // Ignore storage write errors in restricted browsing contexts.
                  }
                  return next;
                })
              }
              aria-label="换行"
              aria-pressed={wrap}
              data-testid="projection-code-wrap"
              className={cn(
                "oc-btn-tactile inline-flex items-center gap-1 rounded-md border px-2 py-1 text-caption font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                wrap
                  ? "border-accent/30 bg-accent-soft text-accent"
                  : "border-transparent text-muted hover:bg-hover hover:text-fg",
              )}
            >
              <WrapText size={13} strokeWidth={1.7} aria-hidden />
              <span>换行</span>
            </button>
            <button
              type="button"
              onClick={() => void copyPayload(projection.code)}
              aria-label="复制"
              data-testid="projection-code-copy"
              className={cn(
                "oc-btn-tactile inline-flex min-w-[4.25rem] items-center justify-center gap-1 rounded-md border px-2 py-1 text-caption font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                copied
                  ? "border-success/30 bg-success-soft text-success"
                  : "border-transparent text-muted hover:bg-hover hover:text-fg",
              )}
            >
              {copied ? <Check size={13} strokeWidth={2} className="oc-check-pop" aria-hidden /> : <Copy size={13} strokeWidth={1.7} aria-hidden />}
              <span>{copied ? "已复制" : "复制"}</span>
            </button>
            <IconButton
              aria-label="关闭投射预览"
              title="关闭投射预览"
              size="sm"
              shape="square"
              data-testid="projection-close"
              onClick={onDismiss}
            >
              <X size={14} strokeWidth={1.7} />
            </IconButton>
          </div>
        </div>
        <div className="wb-projection-code-scroll">
          <pre
            className={cn(
              "wb-projection-code-pre",
              showLineNumbers && "flex items-start",
              wrap && "whitespace-pre-wrap break-words",
            )}
          >
            {showLineNumbers && (
              <span aria-hidden className="wb-projection-gutter" data-testid="projection-code-gutter">
                {Array.from({ length: lineCount }, (_, i) => (
                  <span key={i + 1} className="block">
                    {i + 1}
                  </span>
                ))}
              </span>
            )}
            {highlightedHtml ? (
              <code
                className="hljs min-w-0 flex-1 font-mono"
                // biome-ignore lint/security/noDangerouslySetInnerHtml: highlight.js escapes all source HTML entities
                dangerouslySetInnerHTML={{ __html: highlightedHtml }}
              />
            ) : (
              <code className="min-w-0 flex-1 font-mono">{projection.code}</code>
            )}
          </pre>
        </div>
      </div>
    );
  }

  const colCount = projection.headers.length || projection.rows[0]?.length || 0;
  const query = filter.trim().toLowerCase();
  const indexedRows = projection.rows.map((cells, idx) => ({ idx, cells }));
  const visibleRows = query
    ? indexedRows.filter(({ cells }) => cells.some((c) => c.toLowerCase().includes(query)))
    : indexedRows;
  const tsvText = projection.copyText ?? formatTableAsTsv(projection.headers, projection.rows);

  return (
    <div className="wb-projection-shell" data-testid="workbench-projection-table">
      <div className="wb-action-bar">
        <div className="wb-action-meta">
          <button
            type="button"
            onClick={onDismiss}
            data-testid="projection-back"
            className="inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-1 text-caption font-medium text-muted transition-colors hover:bg-hover hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <ChevronLeft size={14} strokeWidth={1.75} aria-hidden />
            <span>返回{backLabel}</span>
          </button>
          <span className="h-3.5 w-px shrink-0 bg-border" aria-hidden />
          <span className="inline-flex min-w-0 items-center gap-1.5 text-caption font-medium text-fg">
            <Table2 size={13} strokeWidth={1.7} aria-hidden className="shrink-0 text-muted" />
            <span className="truncate">{projection.title || "表格预览"}</span>
          </span>
          <span className="shrink-0 font-mono text-micro tabular-nums text-faint" data-testid="projection-table-stats">
            {query
              ? `${visibleRows.length} / ${projection.rows.length} 行 · ${colCount} 列`
              : `${projection.rows.length} 行 · ${colCount} 列`}
          </span>
        </div>
        <div className="wb-action-controls">
          {projection.rows.length > 3 && (
            <input
              type="search"
              aria-label="筛选表格行"
              placeholder="筛选行…"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              data-testid="projection-table-filter"
              className="wb-projection-filter-input"
            />
          )}
          <button
            type="button"
            onClick={() => void copyPayload(tsvText)}
            aria-label="复制表格"
            data-testid="projection-table-copy"
            className={cn(
              "oc-btn-tactile inline-flex items-center gap-1 rounded-md border px-2 py-1 text-caption font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              copied
                ? "border-success/30 bg-success-soft text-success"
                : "border-transparent text-muted hover:bg-hover hover:text-fg",
            )}
          >
            {copied ? <Check size={13} strokeWidth={2} className="oc-check-pop" aria-hidden /> : <Copy size={13} strokeWidth={1.7} aria-hidden />}
            <span>{copied ? "已复制" : "复制表格"}</span>
          </button>
          <IconButton
            aria-label="关闭投射预览"
            title="关闭投射预览"
            size="sm"
            shape="square"
            data-testid="projection-close"
            onClick={onDismiss}
          >
            <X size={14} strokeWidth={1.7} />
          </IconButton>
        </div>
      </div>
      <WorkbenchProjectionTable
        headers={projection.headers}
        visibleRows={visibleRows}
        colCount={colCount}
      />
    </div>
  );
}

function WorkbenchProjectionTable({
  headers,
  visibleRows,
  colCount,
}: {
  headers: string[];
  visibleRows: Array<{ idx: number; cells: string[] }>;
  colCount: number;
}) {
  return (
    <div className="wb-projection-table-scroll">
      <table className="wb-data-table" data-testid="projection-data-table">
        <thead>
          <tr>
            <th className="wb-row-gutter px-2 py-2 text-caption font-medium text-faint" aria-label="行号">
              #
            </th>
            {headers.map((header, i) => (
              <th key={`h-${i}`} className="px-3 py-2 text-caption font-semibold text-fg">
                {header}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {visibleRows.length === 0 ? (
            <tr>
              <td colSpan={colCount + 1} className="py-8 text-center text-meta text-muted">
                没有匹配的行
              </td>
            </tr>
          ) : (
            visibleRows.map(({ idx, cells }) => (
              <tr key={`r-${idx}`}>
                <td className="wb-row-gutter">{idx + 1}</td>
                {Array.from({ length: colCount }, (_, colIdx) => (
                  <td key={`c-${colIdx}`}>{cells[colIdx] ?? ""}</td>
                ))}
              </tr>
            ))
          )}
        </tbody>
      </table>
    </div>
  );
}

function WorkbenchEmptyStage() {
  return (
    <div
      className="wb-empty-stage"
      data-testid="outputs-empty"
      data-workbench-empty-card="true"
    >
      <div className="wb-empty-card">
        <span className="oc-icon-badge flex size-10 items-center justify-center rounded-xl text-faint" aria-hidden>
          <Inbox size={19} strokeWidth={1.75} />
        </span>
        <p className="text-body font-semibold text-fg">还没有产出</p>
        <p className="text-meta leading-relaxed text-muted">
          助手写的文件、生成的图片、查过的网页会按轮汇总在这里。
        </p>
        <div className="wb-empty-tip">
          <PanelRightOpen size={14} strokeWidth={1.7} aria-hidden className="shrink-0 text-accent" />
          <span>点击对话中代码块或宽表格顶栏的「在工作台展开」，可在此全宽检视。</span>
        </div>
      </div>
    </div>
  );
}

type InspectorViewTab = PrimaryPaneTab | "projection";

/** 面板内容(分区 + 当前视图)。桌面 aside 与窄屏 Sheet 共用。`titleId` 供外层容器 aria-labelledby。 */
export const InspectorPanelContent = memo(function InspectorPanelContent({
  messages,
  session,
  version: _version,
  running: runningProp = false,
  request,
  deferredLoader,
  onClose,
  onActiveChange,
  onAnnotateToComposer,
  onStopTurn,
  liveBrowserAgentId,
  liveBrowserAuth,
  fullscreen = false,
  sheet = false,
  onToggleFullscreen,
  titleId,
}: {
  messages: readonly ChatMessage[];
  /** 可选活跃会话对象（OCV5-1150）：与 TurnActivity 共享 selectTurnActivitySnapshot，终态即刻收敛。 */
  session?: ChatSession;
  /** @deprecated 向后兼容保留；messages 已为切片不可变浅拷贝快照，不再依赖 version 强制重算。 */
  version?: number;
  /** 本会话这一轮是否仍在进行(决定「跟随中」)。 */
  running?: boolean;
  request?: PaneRequest | null;
  /** 大记录定位桩的正文取数(聊天区同一套缓存);不传则定位桩显示「没能加载」。 */
  deferredLoader?: DeferredPayloadLoader;
  onClose: () => void;
  /** 当前在详情里查看的那一步 → 源卡片选中态(T-18)。 */
  onActiveChange?: (message: ToolLike | null) => void;
  /** 可选：右侧交付物批注精修时，将结构化修改指令直接回填至左侧 Composer 输入框。 */
  onAnnotateToComposer?: (draft: string) => void;
  /** 可选：停止当前运行中的助手回合（供云浏览器「暂停助手并接管」使用）。 */
  onStopTurn?: () => void;
  /** 可选：云端实时浏览器与人工接管的目标智能体及鉴权会话（OCV5-813）。 */
  liveBrowserAgentId?: string;
  liveBrowserAuth?: AuthSession | null;
  /** 是否处于全屏/影院阅读模式。 */
  fullscreen?: boolean;
  /** 是否渲染在移动端/平板端底部 Sheet 中（去掉多余顶部安全区并启用「2-Bar」紧凑阅读器）。 */
  sheet?: boolean;
  /** 切换全屏/影院阅读模式。 */
  onToggleFullscreen?: () => void;
  titleId?: string;
}) {
  // 浏览器卡点进来:那一步不在顶层轮里(团队子任务等)就退回按需单步详情,不落到一个没有它的「浏览器」页。
  // OCV5-844:「过程」不再是常驻 Tab，带具体 message 的 steps 请求进入 StepDetail 下钻；无 message 则落回「产出」。
  const resolveRequest = (
    req: PaneRequest,
  ): { kind: "step"; message: ToolLike } | { kind: "tab"; tab: PrimaryPaneTab } | null => {
    if (!req.tab) {
      return req.targetPath || req.manifestSrc || req.previewUrl ? { kind: "tab", tab: "outputs" } : null;
    }
    if (req.tab === "browser" && req.message && turnIndexOf(collectWorkTurns(messages), req.message as { id?: string }) < 0) {
      return { kind: "step", message: req.message };
    }
    if (req.tab === "steps") {
      return req.message ? { kind: "step", message: req.message } : { kind: "tab", tab: "outputs" };
    }
    return { kind: "tab", tab: toPrimaryTab(req.tab) };
  };
  const [tab, setTabState] = useState<PrimaryPaneTab>(() => {
    const resolved = request ? resolveRequest(request) : null;
    if (resolved?.kind === "tab") return resolved.tab;
    const stored = readStoredTabPreference();
    if (stored) return stored;
    if (messages.length === 0 && liveBrowserAgentId && liveBrowserAuth) return "browser";
    return readStoredTab();
  });
  const [selected, setSelected] = useState<ToolLike | null>(() => {
    const resolved = request ? resolveRequest(request) : null;
    return resolved?.kind === "step" ? resolved.message : null;
  });
  const [targetOutput, setTargetOutput] = useState<TargetOutputRequest | null>(() => targetOutputFromRequest(request));
  const fallbackTitleId = useId();
  const headingId = titleId ?? fallbackTitleId;
  const idBase = useId();

  const setTab = (next: PrimaryPaneTab) => {
    setTabState(next);
    writeStoredTab(next);
    setSelected(null);
    setFollow(false);
  };

  void _version;
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const turnSnapshot = useMemo(
    () => (session ? selectTurnActivitySnapshot(session, { messages }) : null),
    [session, messages],
  );
  const running = turnSnapshot ? turnSnapshot.running : runningProp;

  const { stepsKey, todosKey, userLinkKey, turnsKey } = computeInspectorFingerprints(messages, running);
  // biome-ignore lint/correctness/useExhaustiveDependencies: stepsKey / turnsKey / todosKey 精确捕获影响面板数据的消息变化，流式纯文本 delta 跳过全量扫描
  const steps = useMemo(() => collectPaneSteps(messagesRef.current).steps, [stepsKey]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: turnsKey 覆盖所有轮次/工具/产出相关变化
  const { workTurns, turnsMessages } = useMemo(
    () => ({ workTurns: collectWorkTurns(messagesRef.current), turnsMessages: messagesRef.current }),
    [turnsKey],
  );
  // biome-ignore lint/correctness/useExhaustiveDependencies: todosKey 仅随 plan / TodoWrite 变化
  const todos = useMemo(() => extractLatestTodos(messagesRef.current, 0), [todosKey]);
  const lastTurn = workTurns.length - 1;
  // 产出页看的那一轮:null = 最新一轮(新一轮开始时自动跟过去);翻到旧轮时记它的 key。
  const turnKeyFor = (message: ToolLike | null | undefined, targetPath?: string): string | null => {
    const i = message
      ? turnIndexOf(workTurns, message as { id?: string } | null | undefined)
      : targetPath
        ? findTurnIndexForPath(workTurns, targetPath)
        : -1;
    return i < 0 || i === lastTurn ? null : (workTurns[i]?.key ?? null);
  };
  const turnScoped = (t: PaneRequest["tab"]) => t !== undefined && (t === "outputs" || t === "changes" || t === "browser");
  const [turnKey, setTurnKey] = useState<string | null>(() =>
    request && (turnScoped(request.tab) || Boolean(request.targetPath))
      ? turnKeyFor(request.message, request.targetPath)
      : null,
  );
  const keyedTurn = turnKey === null ? -1 : workTurns.findIndex((t) => t.key === turnKey);
  const outputsIndex = keyedTurn >= 0 ? keyedTurn : lastTurn;
  // 「浏览器」页看的那一步(从浏览器卡点进来时);null = 默认(最新一张截图)。
  const [browserFocus, setBrowserFocus] = useState<string | null>(() =>
    request?.tab === "browser" ? (idOf(request.message) ?? null) : null,
  );
  const latest = steps.at(-1)?.message ?? null;
  // 首次挂载带着请求(面板 / 底部抽屉刚打开)时和后续请求一样:运行中点开最新那张卡就跟随。
  const [follow, setFollow] = useState(() => {
    const resolved = request ? resolveRequest(request) : null;
    return resolved?.kind === "step" && running && sameMessage(resolved.message, latest);
  });
  // 选中按消息 id 记:历史重载 / 同步会用同 id 的新对象替换旧行,按引用记会停在旧正文上。
  // 不在顶层步骤里的消息(团队子任务 / demo)按原对象显示。
  const resolveSelected = (m: ToolLike | null): ToolLike | null => {
    if (!m) return null;
    const id = idOf(m);
    return (id ? steps.find((s) => s.message.id === id)?.message : undefined) ?? m;
  };
  // OCV5-844: 按需下钻到单步全文查看器（有具体步骤选中或跟随最新步时生效）。
  const stepShown: ToolLike | null = follow ? (latest ?? resolveSelected(selected)) : resolveSelected(selected);

  // 大记录定位桩没有命令和输出,认不出是浏览器步:换成请求带来的完整消息,或页面缓存里已取到的正文。
  const clicked = request?.message as ChatMessage | undefined;
  const clickedFull = (m: ChatMessage) => (clicked?._payloadDeferred !== true && sameMessage(clicked, m) ? clicked : null);
  // OCV5-629:收起的过程不再替面板预取 >1 MiB 定位桩(OCV5-627),带大截图的浏览器步只剩定位桩。面板开着时
  // 自己补取当前查看轮里缺正文的 tool 定位桩:每条只取一次(失败不自动重试,不循环),走同一 deferredLoader
  // (生产里按记录身份共享任务与页面缓存),取回的正文留在本面板用于认浏览器步;只在面板卸载时中止。
  // 「步骤」页正在自取的那一条由 StepDetail 负责,这里不重复发起。
  const loaderRef = useRef(deferredLoader);
  loaderRef.current = deferredLoader;
  const probeRef = useRef<{ controller: AbortController; started: Set<string>; records: Map<string, ChatMessage | null> } | null>(null);
  const [probeVersion, setProbeVersion] = useState(0);
  const probedRecord = (m: ChatMessage): ChatMessage | null => {
    const key = toolLocatorKey(m);
    return (key && probeRef.current?.records.get(key)) || null;
  };
  const stepShownId = idOf(stepShown);
  const probeTargets = (workTurns[outputsIndex]?.steps ?? []).filter((m) => {
    const key = toolLocatorKey(m);
    if (!key || m.id === stepShownId || clickedFull(m)) return false;
    if (probeRef.current?.records.has(key)) return false;
    return !peekRecord(m, deferredLoader);
  });
  const probeKey = probeTargets.map((m) => toolLocatorKey(m)).join("|");
  const browserProbing = probeTargets.length > 0 && !!deferredLoader?.fetch;
  // biome-ignore lint/correctness/useExhaustiveDependencies: probeKey 已覆盖目标集合;loader 经 ref 读,避免每次渲染新对象触发重取
  useEffect(() => {
    const loader = loaderRef.current;
    if (!loader?.fetch || probeTargets.length === 0) return;
    probeRef.current ??= { controller: new AbortController(), started: new Set(), records: new Map() };
    const probe = probeRef.current;
    for (const m of probeTargets) {
      const key = toolLocatorKey(m);
      if (!key || probe.started.has(key)) continue;
      probe.started.add(key);
      loader.fetch(m._turnTapeId as string, m._recordOrdinal as number, expectedOf(m), probe.controller.signal)
        .then(
          (records) => pickRecord(records, m),
          () => null,
        )
        .then((record) => {
          if (probe.controller.signal.aborted) return;
          probe.records.set(key, record);
          setProbeVersion((n) => n + 1);
        });
    }
  }, [probeKey]);
  // 卸载时中止并丢弃(StrictMode 的模拟卸载后,重挂会重新补取,不会停在一个已中止的探针上)。
  useEffect(
    () => () => {
      probeRef.current?.controller.abort();
      probeRef.current = null;
    },
    [],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: probeVersion 是补取正文到达的信号(正文在 ref 里)
  const browserTurns = useMemo(
    () =>
      workTurns.map((t) => ({
        ...t,
        steps: t.steps.map((m) =>
          m._payloadDeferred === true ? (clickedFull(m) ?? peekRecord(m, deferredLoader) ?? probedRecord(m) ?? m) : m,
        ),
      })),
    [workTurns, clicked, deferredLoader, probeVersion],
  );
  const viewedTurn = browserTurns[outputsIndex];
  const browserCount = useMemo(
    () => (viewedTurn ? viewedTurn.steps.filter((m) => isBrowserStepMessage(m)).length : 0),
    [viewedTurn],
  );
  // 停在「浏览器」页而这一轮的大记录还在补取:先给读取态,不退回产出(取完仍没有浏览器步再退回)。
  const browserPending = tab === "browser" && browserCount === 0 && browserProbing;
  const liveBrowserAvailable = Boolean(liveBrowserAgentId && liveBrowserAuth);
  const latestTurnSteps = browserTurns[lastTurn]?.steps;
  // 只有当前轮真正存在正在执行中的浏览器工具步时，才把实时浏览器标记为「助手操作中」，
  // 避免普通聊天 / 写代码 / 思考阶段误锁浏览器或误报「助手正在操作浏览器」。
  const liveBrowserRunning = useMemo(
    () =>
      running &&
      Boolean(
        latestTurnSteps?.some(
          (m) =>
            isBrowserStepMessage(m) &&
            resolveToolStatus(normalizeToolForDisplay(m)).kind === "running",
        ),
      ),
    [latestTurnSteps, running],
  );
  const [consumedHandoffNonce, setConsumedHandoffNonce] = useState<number | null>(null);
  const liveBrowserHandoff = useMemo(
    () =>
      request?.tab === "browser" && request.liveBrowser && request.nonce !== consumedHandoffNonce
        ? { ...request.liveBrowser, nonce: request.nonce }
        : null,
    [request, consumedHandoffNonce],
  );

  const { sessionId: chatSessionId } = useChatInteraction();
  const browserSessionKey = chatSessionId ?? "__default__";

  const [projection, setProjection] = useState<WorkbenchProjection | null>(
    () => request?.projection ?? null,
  );
  const [projectionFocused, setProjectionFocused] = useState<boolean>(
    () => Boolean(request?.projection),
  );
  const prevProjectionSessionRef = useRef(browserSessionKey);
  useEffect(() => {
    if (prevProjectionSessionRef.current === browserSessionKey) return;
    prevProjectionSessionRef.current = browserSessionKey;
    setProjection(request?.projection ?? null);
    setProjectionFocused(Boolean(request?.projection));
  }, [browserSessionKey, request?.projection]);

  // 独立挂载 InspectorPanelContent（如单测或无外层状态桥）时也支持响应代码块/宽表格一键投射事件。
  useEffect(() => {
    return subscribeWorkbenchProjection((input) => {
      setProjection((prev) => ({
        ...input,
        nonce: Math.max(Date.now(), (prev?.nonce ?? 0) + 1),
        sessionId: chatSessionId ?? null,
      }));
      setProjectionFocused(true);
      setSelected(null);
      setFollow(false);
    });
  }, [chatSessionId]);

  useEffect(() => {
    const sid = chatSessionId ?? null;
    publishSessionWorkbenchProjection(sid, Boolean(projection));
    return () => {
      publishSessionWorkbenchProjection(sid, false);
    };
  }, [chatSessionId, projection]);

  const view: PrimaryPaneTab =
    (tab === "plan" && todos.length === 0) ||
    (tab === "browser" && browserCount === 0 && !browserPending && !liveBrowserAvailable)
      ? "outputs"
      : tab;
  const shown: ToolLike | null = stepShown;
  const activeView: InspectorViewTab = !shown && projection && projectionFocused ? "projection" : view;
  const index = shown ? steps.findIndex((s) => sameMessage(s.message, shown)) : -1;
  const following = follow && running && !!latest;

  // B-P0-4: 实时浏览器保活 —— 只要当前会话挂载过 BrowserView 且具备实时浏览器能力，
  // 切去「产出 / 计划 / 投射」Tab 或下钻 StepDetail 时仅用 CSS hidden 隐藏，不卸载 BrowserView，
  // 仅在切换会话（sessionId 变化）或关闭工作台时才卸载。
  const browserVisible = !shown && activeView === "browser" && !browserPending;
  const [browserMountedFor, setBrowserMountedFor] = useState<string | null>(() =>
    liveBrowserAvailable && browserVisible ? browserSessionKey : null,
  );
  useEffect(() => {
    if (!liveBrowserAvailable) {
      setBrowserMountedFor(null);
    } else if (browserVisible) {
      setBrowserMountedFor(browserSessionKey);
    } else if (browserMountedFor !== null && browserMountedFor !== browserSessionKey) {
      setBrowserMountedFor(null);
    }
  }, [liveBrowserAvailable, browserVisible, browserSessionKey, browserMountedFor]);
  // Only suggest an explicit link from the latest user message, never a tool result or a truncated title.
  // biome-ignore lint/correctness/useExhaustiveDependencies: userLinkKey 仅随最新用户消息变化
  const browserLink = useMemo(
    () => (liveBrowserAvailable ? latestBrowserLink(messagesRef.current) : undefined),
    [liveBrowserAvailable, userLinkKey],
  );
  const renderBrowserView = browserVisible || (liveBrowserAvailable && browserMountedFor === browserSessionKey);

  const handledNonce = useRef(request?.nonce);
  // biome-ignore lint/correctness/useExhaustiveDependencies: 只响应新请求(nonce);latest / running 取请求到来那一刻
  useEffect(() => {
    if (!request || request.nonce === handledNonce.current) return;
    handledNonce.current = request.nonce;
    if (request.projection) {
      setProjection(request.projection);
      setProjectionFocused(true);
      setSelected(null);
      setFollow(false);
      return;
    }
    const resolved = resolveRequest(request);
    if (!resolved) return;
    setProjectionFocused(false);
    if (resolved.kind === "step") {
      setSelected(resolved.message);
      // 运行中从最新那张卡点开 = 想看它往下走:直接跟随。
      setFollow(running && sameMessage(resolved.message, latest));
      return;
    }
    setSelected(null);
    setFollow(false);
    setTabState(resolved.tab);
    const nextTarget = targetOutputFromRequest(request);
    if (resolved.tab === "outputs") {
      setTargetOutput(nextTarget);
      setTurnKey(turnKeyFor(request.message, request.targetPath));
    } else if (resolved.tab === "browser") {
      setTurnKey(turnKeyFor(request.message));
      setBrowserFocus(idOf(request.message) ?? null);
    }
  }, [request]);

  useEffect(() => {
    onActiveChange?.(shown);
  }, [shown, onActiveChange]);
  useEffect(() => () => onActiveChange?.(null), [onActiveChange]);

  const pick = (message: ToolLike) => {
    setSelected(message);
    setFollow(running && sameMessage(message, latest));
  };
  const goTo = (i: number) => {
    const target = steps[i]?.message;
    if (target) pick(target);
  };
  const openStep = (message: ToolLike) => {
    setSelected(message);
    setFollow(false);
  };

  const detailPaneRef = useRef<HTMLDivElement>(null);

  // B-P1-5: 在捕获阶段拦截单步下钻态 / 投射预览态的 Escape，确保优先于 Radix Sheet(DismissableLayer)
  // 与外层 InspectorPanel 顶层关闭监听器，逐级退回所属分区而非直接关闭整个右侧工作台或抽屉；
  // 全屏影院阅读模式仍优先退出全屏（保留下钻/投射上下文），再按一次 Esc 退出下钻/投射。
  const inSubView = Boolean(shown || (projection && projectionFocused));
  useEffect(() => {
    if (!inSubView || fullscreen) return;
    const onEscapeCapture = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      if (e.altKey || e.ctrlKey || e.metaKey) return;
      if (!(e.target instanceof Node) || !detailPaneRef.current?.contains(e.target)) return;
      e.preventDefault();
      e.stopPropagation();
      if (shown) {
        setSelected(null);
        setFollow(false);
      } else {
        setProjectionFocused(false);
        setProjection(null);
      }
      requestAnimationFrame(() => {
        detailPaneRef.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus();
      });
    };
    window.addEventListener("keydown", onEscapeCapture, true);
    return () => window.removeEventListener("keydown", onEscapeCapture, true);
  }, [inSubView, shown, fullscreen]);

  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!shown || index < 0) return;
    if (e.altKey || e.ctrlKey || e.metaKey || e.defaultPrevented) return;
    if (isEditableTarget(e.target)) return;
    const el = e.target instanceof HTMLElement ? e.target : null;
    if (el?.closest('[role="tablist"],[role="separator"]')) return;
    const key = e.key.toLowerCase();
    if ((key === "arrowleft" || key === "k") && index > 0) {
      e.preventDefault();
      goTo(index - 1);
    } else if ((key === "arrowright" || key === "j") && index < steps.length - 1) {
      e.preventDefault();
      goTo(index + 1);
    }
  };

  const subtleCount = (n: number) =>
    n > 0 ? <span className="ml-1 text-caption font-normal tabular-nums text-faint">{n}</span> : null;
  const tabItems: { value: InspectorViewTab; label: ReactNode }[] = [
    ...(projection
      ? [
          {
            value: "projection" as const,
            label: (
              <span className="inline-flex items-center gap-1.5" data-testid="pane-projection-tab">
                {projection.kind === "code" ? (
                  <Code2 size={14} strokeWidth={1.65} aria-hidden />
                ) : (
                  <Table2 size={14} strokeWidth={1.65} aria-hidden />
                )}
                <span>{projection.kind === "code" ? "代码预览" : "表格预览"}</span>
              </span>
            ),
          },
        ]
      : []),
    {
      value: "outputs",
      label: (
        <span className="inline-flex items-center gap-1.5">
          <AtelierLazyIcon name="deliverables" size={14} />
          <span>产出</span>
        </span>
      ),
    },
    ...(browserCount > 0 || browserPending || liveBrowserAvailable
      ? [
          {
            value: "browser" as const,
            label: (
              <span className="inline-flex items-center gap-1.5">
                <AtelierLazyIcon name="browser" size={14} />
                <span>浏览器{subtleCount(browserCount)}</span>
              </span>
            ),
          },
        ]
      : []),
    ...(todos.length > 0
      ? [
          {
            value: "plan" as const,
            label: (
              <span className="inline-flex items-center gap-1.5">
                <SolarIcon name="tasks" size={14} />
                <span>计划</span>
              </span>
            ),
          },
        ]
      : []),
  ];

  const hasSessionContent = useMemo(() => {
    if (projection || steps.length > 0 || todos.length > 0 || browserCount > 0 || browserPending) {
      return true;
    }
    if (targetOutput?.path || targetOutput?.manifestSrc || targetOutput?.previewUrl) {
      return true;
    }
    return hasSessionWorkbenchContent(turnsMessages);
  }, [projection, steps.length, todos.length, browserCount, browserPending, targetOutput, turnsMessages]);
  const isWorkbenchEmpty = !hasSessionContent && !shown && activeView === "outputs";
  const showRecessedEmptyCard =
    activeView === "outputs" &&
    !shown &&
    workTurns.length === 0 &&
    !targetOutput?.path &&
    !targetOutput?.manifestSrc;

  return (
    <WorkbenchSheetContext.Provider value={sheet}>
    <InspectorStopTurnContext.Provider value={onStopTurn}>
    <div
      ref={detailPaneRef}
      className={cn("flex min-h-0 flex-1 flex-col", isWorkbenchEmpty ? "wb-panel-empty-shell" : "bg-surface")}
      onKeyDown={onKeyDown}
      data-testid="detail-pane"
      data-workbench-empty={isWorkbenchEmpty ? "true" : undefined}
    >
      <header
        data-testid="pane-header"
        className={cn(
          "flex min-h-12 shrink-0 items-center gap-1.5 border-b border-border px-4",
          isWorkbenchEmpty ? "wb-panel-empty-shell" : "bg-surface",
          (!sheet || fullscreen) && "header-safe-t",
        )}
      >
        <h2 id={headingId} className="sr-only text-ellipsis">
          会话工作区
        </h2>
        <div className="min-w-0 flex-1">
          <Tabs
            variant="underline"
            size="sm"
            bordered={false}
            value={activeView}
            onValueChange={(v) => {
              if (v === "projection") {
                setProjectionFocused(true);
                setSelected(null);
                setFollow(false);
                return;
              }
              setProjectionFocused(false);
              setTab(v as PrimaryPaneTab);
            }}
            items={tabItems}
            idBase={idBase}
            aria-label="会话工作区分区"
            className="h-12 [&_[role=tab]]:h-full [&_[role=tab]]:pb-0"
          />
        </div>
        {onToggleFullscreen && (fullscreen || !(activeView === "browser" && liveBrowserAvailable && !shown)) && (
          <IconButton
            aria-label={fullscreen ? "退出全屏阅读" : "全屏阅读"}
            title={fullscreen ? "恢复默认高度 (Esc)" : "全屏沉浸阅读"}
            size="sm"
            shape="square"
            className="oc-spring-press oc-icon-nudge"
            data-testid="pane-fullscreen-toggle"
            onClick={onToggleFullscreen}
          >
            {fullscreen ? <Minimize2 size={15} strokeWidth={1.65} /> : <Maximize2 size={15} strokeWidth={1.65} />}
          </IconButton>
        )}
        <IconButton
          aria-label="关闭会话工作区"
          title="关闭会话工作区"
          size="sm"
          shape="square"
          className="oc-spring-press"
          data-inspector-close=""
          onClick={onClose}
        >
          <X size={16} strokeWidth={1.65} />
        </IconButton>
      </header>
      <div
        id={`${idBase}-panel-${activeView}`}
        role="tabpanel"
        aria-labelledby={`${idBase}-tab-${activeView}`}
        className="flex min-h-0 flex-1 flex-col"
      >
        {renderBrowserView && (
          <div
            className={browserVisible ? "flex min-h-0 flex-1 flex-col" : "hidden"}
            aria-hidden={!browserVisible || undefined}
            data-testid="pane-browser-keepalive"
          >
            <LazyBoundary fallback={<OutputsFallback />}>
              <BrowserView
                key={browserSessionKey}
                turns={browserTurns}
                index={outputsIndex}
                running={liveBrowserRunning && outputsIndex === lastTurn}
                liveRunning={liveBrowserRunning}
                paneHidden={!browserVisible}
                suggestedUrl={browserLink}
                focusId={browserFocus}
                onSelectTurn={(i) => {
                  const t = workTurns[i];
                  if (t) setTurnKey(i === lastTurn ? null : t.key);
                  setBrowserFocus(null);
                }}
                onOpenStep={openStep}
                liveBrowserAgentId={liveBrowserAgentId}
                liveBrowserAuth={liveBrowserAuth}
                liveHandoff={liveBrowserHandoff}
                onHandoffSettled={setConsumedHandoffNonce}
                onAnnotateToComposer={onAnnotateToComposer}
              />
            </LazyBoundary>
          </div>
        )}
        {shown ? (
          <StepDetail
            message={shown}
            loader={deferredLoader}
            index={index}
            total={steps.length}
            following={following}
            showLatest={!!latest && !sameMessage(shown, latest)}
            backLabel={primaryTabLabel(view)}
            onBack={() => {
              setSelected(null);
              setFollow(false);
            }}
            onPrev={() => goTo(index - 1)}
            onNext={() => goTo(index + 1)}
            onLatest={() => setFollow(true)}
          />
        ) : activeView === "projection" && projection ? (
          <WorkbenchProjectionView
            projection={projection}
            backLabel={primaryTabLabel(view)}
            onDismiss={() => {
              setProjectionFocused(false);
              setProjection(null);
            }}
          />
        ) : activeView === "browser" && browserPending ? (
          <div className="flex items-center gap-2 px-4 py-4 text-meta text-muted" data-testid="browser-hydrating">
            <Spinner size={13} className="text-accent" />
            正在读取这一轮的浏览器记录…
          </div>
        ) : showRecessedEmptyCard ? (
          <WorkbenchEmptyStage />
        ) : activeView === "outputs" ? (
          <LazyBoundary fallback={<OutputsFallback />}>
            <OutputsView
              messages={turnsMessages}
              turns={workTurns}
              index={outputsIndex}
              running={running && outputsIndex === lastTurn}
              targetOutput={targetOutput}
              onSelectTurn={(i) => {
                const t = workTurns[i];
                if (t) setTurnKey(i === lastTurn ? null : t.key);
                setTargetOutput(null);
              }}
              onOpenStep={openStep}
              onAnnotateToComposer={onAnnotateToComposer}
            />
          </LazyBoundary>
        ) : activeView === "plan" ? (
          <PlanView todos={todos} />
        ) : null}
      </div>
    </div>
    </InspectorStopTurnContext.Provider>
    </WorkbenchSheetContext.Provider>
  );
});

/**
 * 宽屏第三列:内联 aside(与 Sidebar/main 并列),左缘拖宽把手(键盘 ← → / Home / End,双击复位)。
 * 焦点管理(T-24):从外面点开(focusNonce 变化)时焦点进面板(关闭按钮),卸载时归还到打开它的那个入口;
 * 页面加载时按记忆直接展开的面板不抢焦点。Escape 只在焦点在面板里时关闭面板 —— 面板现在可以常开,
 * 在别处按 Esc(取消输入法、关弹层、停止生成)不该顺手把它关掉。
 */
export const InspectorPanel = memo(function InspectorPanel({
  width,
  resizing = false,
  widthMin,
  widthMax,
  sidebarWidth,
  onResizeStart,
  onResizeKeyDown,
  focusNonce,
  onClose,
  ...content
}: Omit<Parameters<typeof InspectorPanelContent>[0], "titleId" | "fullscreen" | "onToggleFullscreen"> & {
  width?: number;
  resizing?: boolean;
  widthMin?: number;
  widthMax?: number;
  /** 可选：显式传入当前真实左侧栏宽度（折叠态为 0）；缺省自动观测桌面侧栏实时宽度，不再硬编码 268px。 */
  sidebarWidth?: number;
  onResizeStart?: (e: ReactPointerEvent) => void;
  onResizeKeyDown?: (e: ReactKeyboardEvent) => void;
  focusNonce?: number;
}) {
  const asideRef = useRef<HTMLElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const fullscreenReturnFocusRef = useRef<HTMLElement | null>(null);
  const prevFullscreenRef = useRef(false);
  const titleId = useId();
  const fullscreenTitleId = useId();
  const [fullscreen, setFullscreen] = useState(false);
  const [viewportWidth, setViewportWidth] = useState(() =>
    typeof window !== "undefined" ? window.innerWidth : 1440,
  );
  const [observedSidebarWidth, setObservedSidebarWidth] = useState<number>(() =>
    sidebarWidth !== undefined ? Math.max(0, Math.round(sidebarWidth)) : measureDesktopSidebarWidth(),
  );

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onResize = () => setViewportWidth(window.innerWidth);
    window.addEventListener("resize", onResize, { passive: true });
    return () => window.removeEventListener("resize", onResize);
  }, []);

  useEffect(() => {
    if (sidebarWidth !== undefined) {
      return;
    }
    const sync = () => setObservedSidebarWidth(measureDesktopSidebarWidth());
    sync();
    const unsubWidth = subscribeResizableWidth(SIDEBAR_WIDTH_STORAGE_KEY, sync);
    let resizeObserver: ResizeObserver | null = null;
    const attachSidebarObserver = () => {
      resizeObserver?.disconnect();
      const sidebarAside = document
        .querySelector<HTMLElement>('[data-testid="sidebar-resize-handle"]')
        ?.closest("aside");
      if (sidebarAside && typeof ResizeObserver !== "undefined") {
        resizeObserver = new ResizeObserver(sync);
        resizeObserver.observe(sidebarAside);
      }
    };
    attachSidebarObserver();
    const parent = asideRef.current?.parentElement;
    const mutationObserver =
      parent && typeof MutationObserver !== "undefined"
        ? new MutationObserver(() => {
            sync();
            attachSidebarObserver();
          })
        : null;
    if (parent && mutationObserver) {
      mutationObserver.observe(parent, { childList: true });
    }
    return () => {
      unsubWidth();
      resizeObserver?.disconnect();
      mutationObserver?.disconnect();
    };
  }, [sidebarWidth]);

  const effectiveMin = widthMin ?? DETAIL_PANE_WIDTH.min;
  const configuredMax = widthMax ?? DETAIL_PANE_WIDTH.max;
  const resolvedSidebarWidth =
    sidebarWidth !== undefined ? Math.max(0, Math.round(sidebarWidth)) : observedSidebarWidth;
  const effectiveMax = Math.max(
    effectiveMin,
    viewportWidth >= 1024
      ? Math.min(configuredMax, computeDynamicPaneMaxWidth(viewportWidth, resolvedSidebarWidth))
      : configuredMax,
  );
  const effectiveWidth =
    width !== undefined ? Math.min(effectiveMax, Math.max(effectiveMin, Math.round(width))) : undefined;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // Radix 弹层(Dialog/Sheet/Popover)处理过的 Escape 会 preventDefault,不抢。
      if (e.key !== "Escape" || e.defaultPrevented) return;
      if (fullscreen) {
        e.preventDefault();
        setFullscreen(false);
        return;
      }
      if (!(e.target instanceof Node) || !asideRef.current?.contains(e.target)) return;
      onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, fullscreen]);

  // 全屏影院模式焦点管理：进入时记下原焦点并确保焦点落在全屏浮层内，退出时归还焦点。
  useEffect(() => {
    const wasFullscreen = prevFullscreenRef.current;
    prevFullscreenRef.current = fullscreen;
    if (fullscreen && !wasFullscreen) {
      const active = document.activeElement;
      if (active instanceof HTMLElement && active !== document.body) {
        fullscreenReturnFocusRef.current = active;
      }
      if (
        dialogRef.current &&
        (!(active instanceof Node) || !dialogRef.current.contains(active))
      ) {
        dialogRef.current.focus();
      }
    } else if (!fullscreen && wasFullscreen) {
      const target = fullscreenReturnFocusRef.current;
      fullscreenReturnFocusRef.current = null;
      if (target?.isConnected) {
        target.focus();
      } else {
        asideRef.current?.querySelector<HTMLElement>('[data-testid="pane-fullscreen-toggle"]')?.focus();
      }
    }
  }, [fullscreen]);

  const liveBrowserFocusOwnedRef = useRef(false);
  liveBrowserFocusOwnedRef.current = Boolean(
    content.request?.tab === "browser" &&
      (content.request.liveBrowser?.takeover || content.request.liveBrowser?.expand),
  );

  // 每次从外面点开(换了一步 / 点了顶栏开关)都记下当时的焦点元素并把焦点移进面板;
  // 面板整体卸载时把焦点还给最后那个入口。若焦点已进入面板或实时浏览器接管画布则不抢占。
  useEffect(() => {
    if (focusNonce === undefined) return;
    const active = document.activeElement;
    if (
      active instanceof HTMLElement &&
      active !== document.body &&
      !asideRef.current?.contains(active)
    ) {
      returnFocusRef.current = active;
    }
    const raf = requestAnimationFrame(() => {
      if (liveBrowserFocusOwnedRef.current) return;
      const curr = document.activeElement;
      if (
        curr instanceof HTMLElement &&
        (asideRef.current?.contains(curr) ||
          curr.closest('[data-testid="live-browser-theater-dialog"]'))
      ) {
        return;
      }
      asideRef.current?.querySelector<HTMLElement>("[data-inspector-close]")?.focus();
    });
    return () => cancelAnimationFrame(raf);
  }, [focusNonce]);

  useEffect(
    () => () => {
      const el = returnFocusRef.current;
      if (el?.isConnected) el.focus();
    },
    [],
  );

  const handleCloseContent = useCallback(() => {
    setFullscreen(false);
    onClose();
  }, [onClose]);
  const handleToggleFullscreen = useCallback(() => {
    setFullscreen((prev) => !prev);
  }, []);

  const asideEmpty =
    !content.request?.projection &&
    !content.request?.message &&
    !content.request?.targetPath &&
    !content.request?.manifestSrc &&
    !content.request?.previewUrl &&
    !hasSessionWorkbenchContent(content.messages);

  // B-P0-1: 始终保持单一 <InspectorPanelContent> 挂载实例；切全屏时仅将外层容器切换为
  // fixed 全屏影院浮层并在原位保留轻占位卡片，避免卸载重建子树导致轮次/文件/页码/批注草稿/StepDetail 丢失。
  return (
    <aside
      ref={asideRef}
      aria-labelledby={titleId}
      data-workbench-empty={asideEmpty ? "true" : undefined}
      style={effectiveWidth !== undefined ? { width: effectiveWidth, maxWidth: effectiveMax } : { maxWidth: effectiveMax }}
      className={cn(
        "relative flex min-h-0 max-w-[62vw] shrink-0 flex-col border-l border-border",
        asideEmpty ? "wb-panel-empty-shell" : "bg-surface",
        effectiveWidth === undefined && "w-[clamp(20rem,36vw,34rem)]",
        resizing && "select-none",
      )}
    >
      {onResizeStart && !fullscreen && (
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="调整会话工作区宽度"
          aria-valuenow={effectiveWidth}
          aria-valuemin={effectiveMin}
          aria-valuemax={effectiveMax}
          title="拖动调整宽度，双击复位默认宽度"
          tabIndex={onResizeKeyDown ? 0 : undefined}
          onKeyDown={onResizeKeyDown}
          onPointerDown={onResizeStart}
          data-testid="pane-resize-handle"
          className={cn(
            "absolute inset-y-0 left-0 z-10 w-1 -translate-x-1/2 cursor-col-resize touch-none outline-none hover:bg-accent/40 focus-visible:bg-accent/60",
            resizing && "bg-accent/40",
          )}
        />
      )}
      {fullscreen && (
        <div
          className="flex flex-1 flex-col items-center justify-center bg-bg/40 px-6 text-center"
          data-testid="pane-fullscreen-docked"
        >
          <div className="oc-surface-card flex max-w-xs flex-col items-center gap-3 rounded-2xl px-6 py-7">
            <span className="oc-icon-badge oc-icon-badge-accent size-11 rounded-xl">
              <Maximize2 size={18} strokeWidth={1.75} aria-hidden />
            </span>
            <p className="text-meta leading-relaxed text-muted">正在全屏阅读</p>
            <button
              type="button"
              onClick={() => setFullscreen(false)}
              className="oc-btn-tactile oc-btn-secondary-craft inline-flex min-h-8 items-center gap-1.5 rounded-lg px-3.5 text-meta font-medium text-fg focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
            >
              <Minimize2 size={13} aria-hidden />
              恢复到侧栏
            </button>
          </div>
        </div>
      )}
      {fullscreen && (
        <button
          type="button"
          tabIndex={-1}
          aria-label="关闭全屏遮罩"
          data-state="open"
          data-testid="pane-fullscreen-backdrop"
          className="fixed inset-0 z-[var(--z-viewer)] border-0 bg-bg/75 p-0 backdrop-blur-md data-[state=open]:oc-backdrop-in"
          onClick={() => setFullscreen(false)}
        />
      )}
      <div
        ref={dialogRef}
        role={fullscreen ? "dialog" : undefined}
        aria-modal={fullscreen ? true : undefined}
        aria-labelledby={fullscreen ? fullscreenTitleId : undefined}
        tabIndex={fullscreen ? -1 : undefined}
        data-state={fullscreen ? "open" : undefined}
        data-testid={fullscreen ? "pane-fullscreen-dialog" : undefined}
        className={
          fullscreen
            ? "oc-surface-popover fixed left-1/2 top-1/2 z-[var(--z-viewer)] flex h-[92dvh] w-[min(94vw,90rem)] -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-2xl outline-none data-[state=open]:oc-dialog-in"
            : "flex min-h-0 flex-1 flex-col"
        }
      >
        {fullscreen && (
          <h2 id={fullscreenTitleId} className="sr-only text-ellipsis">
            会话工作区全屏影院阅读
          </h2>
        )}
        <InspectorPanelContent
          {...content}
          onClose={handleCloseContent}
          fullscreen={fullscreen}
          onToggleFullscreen={handleToggleFullscreen}
          titleId={titleId}
        />
      </div>
    </aside>
  );
});
