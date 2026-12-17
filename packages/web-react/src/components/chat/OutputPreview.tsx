/**
 * 产出页主卡片的正文(懒加载块,OCV5-372 / OCV5-811):把一个文件 / 图片按它本来的样子渲染出来。
 *
 *  - 正文来源:优先用会话里回放出的全文(fileSnapshot,零请求、容器回收后也在);回放不出来时
 *    经现有的媒体签名通道读容器里的当前文件(≤1 MB,与项目产出预览同一套上限与重签)。
 *  - 表格(CSV/TSV)、幻灯片(Marp/Markdown/PPTX)、长文档(Markdown+大纲)、Word/Excel、PDF:
 *    按需懒加载 DeliverableRichPreview，支持筛选排序、16:9 逐页预览、目录阅读与带位置批注回填。
 *  - HTML:沙盒 iframe(allow-scripts、无 same-origin)+ 与聊天里的 HTML 嵌入同一份 CSP(网络只认固定 CDN、禁表单)。
 *  - 源码 / 代码 / 文本:高亮渲染，走只读 Markdown,不执行内嵌 HTML、不自动探测语言。
 */
import { AlertCircle, ChevronLeft, Download, Loader2, RotateCw } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { formatBytes } from "../../lib/chat/download";
import { LazyBoundary } from "../ChunkErrorBoundary";
import { Markdown } from "../../hooks/sharedRenderers";
import { wrapWithCspOnly } from "../embedCsp";
import {
  CODE_HIGHLIGHT_MAX_CHARS,
  TEXT_PREVIEW_CHUNK_BYTES,
  TEXT_PREVIEW_CLIENT_MAX_BYTES,
  TEXT_PREVIEW_MAX_BYTES,
  codeLanguageOf,
  decodeText,
  decodeUtf8Chunk,
  fenceCode,
  fetchSignedCapped,
} from "../../lib/chat/outputPreview";
import { Skeleton } from "../ui";
import { createRetryableLazy } from "../ui/retryableLazy";
import { classifyDeliverable } from "./deliverablePreview";
import { SignedAudio, SignedImg, SignedVideo, useFreshSignedUrl, useSignedDownload } from "../../hooks/assets/media";
import type { OutputKind } from "./workbench";

const DeliverableRichPreview = createRetryableLazy(() =>
  import("./DeliverableRichPreview").then((m) => ({ default: m.DeliverableRichPreview })),
);

export type PreviewView = "preview" | "source";
export type FilePreviewStatus = "loading" | "ready" | "error" | "unavailable";

type ChunkedPreviewMeta = {
  loadedBytes: number;
  totalBytes: number | null;
  hasMore: boolean;
  loadingMore: boolean;
  loadMoreError: string | null;
  reachedClientCap: boolean;
};

type TextState =
  | { phase: "ready"; text: string; origin: "session" | "file"; chunked?: ChunkedPreviewMeta }
  | { phase: "loading" }
  | { phase: "too-large" }
  | { phase: "binary" }
  | { phase: "failed"; message: string };

/** 文件正文:会话回放优先,否则读容器里的当前文件（>1 MB 自动切 200 KB 分片加载，客户端上限 2 MB）。skip=true 时跳过网络拉取。 */
function useFileText(
  path: string,
  replayed: string | null,
  refreshKey: string,
  skip: boolean,
  onStatusChange?: (status: FilePreviewStatus) => void,
): { state: TextState; retry: () => void; loadMore: () => void } {
  const { get } = useFreshSignedUrl(!skip && replayed === null ? path : null);
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<TextState>(() =>
    skip
      ? { phase: "binary" }
      : replayed !== null
        ? { phase: "ready", text: replayed, origin: "session" }
        : { phase: "loading" },
  );
  const stateRef = useRef<TextState>(state);
  stateRef.current = state;
  const loadMoreControllerRef = useRef<AbortController | null>(null);
  const generationRef = useRef(0);

  // biome-ignore lint/correctness/useExhaustiveDependencies: attempt 是「重试」、refreshKey 是「又有工具动过这个文件」的重读信号
  useEffect(() => {
    generationRef.current += 1;
    const gen = generationRef.current;
    loadMoreControllerRef.current?.abort();
    loadMoreControllerRef.current = null;
    if (skip) {
      setState({ phase: "binary" });
      onStatusChange?.("ready");
      return;
    }
    if (replayed !== null) {
      setState({ phase: "ready", text: replayed, origin: "session" });
      onStatusChange?.("ready");
      return;
    }
    const controller = new AbortController();
    setState({ phase: "loading" });
    onStatusChange?.("loading");
    void (async () => {
      try {
        const r = await fetchSignedCapped(get, TEXT_PREVIEW_MAX_BYTES, { signal: controller.signal });
        if (controller.signal.aborted || gen !== generationRef.current) return;
        if (r.kind === "too-large") {
          const first = await fetchSignedCapped(get, TEXT_PREVIEW_CHUNK_BYTES, {
            signal: controller.signal,
            truncate: true,
            offset: 0,
          });
          if (controller.signal.aborted || gen !== generationRef.current) return;
          if (first.kind !== "ok") {
            setState({ phase: "too-large" });
            onStatusChange?.("unavailable");
            return;
          }
          const decoded = decodeUtf8Chunk(first.bytes, {
            trimTrailingIncomplete: first.hasMore,
            stripBom: true,
          });
          if (decoded === null) {
            setState({ phase: "binary" });
            onStatusChange?.("unavailable");
            return;
          }
          const totalBytes = first.totalBytes ?? r.total;
          const loadedBytes = decoded.consumedBytes;
          const hasMore =
            totalBytes !== null ? loadedBytes < totalBytes : first.hasMore;
          setState({
            phase: "ready",
            text: decoded.text,
            origin: "file",
            chunked: {
              loadedBytes,
              totalBytes,
              hasMore,
              loadingMore: false,
              loadMoreError: null,
              reachedClientCap: loadedBytes >= TEXT_PREVIEW_CLIENT_MAX_BYTES,
            },
          });
          onStatusChange?.("ready");
          return;
        }
        const text = decodeText(r.bytes);
        if (text === null) {
          setState({ phase: "binary" });
          onStatusChange?.("unavailable");
        } else {
          setState({ phase: "ready", text, origin: "file" });
          onStatusChange?.("ready");
        }
      } catch (e: unknown) {
        if (controller.signal.aborted || gen !== generationRef.current) return;
        setState({ phase: "failed", message: e instanceof Error ? e.message : String(e) });
        onStatusChange?.("error");
      }
    })();
    return () => {
      controller.abort();
      loadMoreControllerRef.current?.abort();
    };
  }, [replayed, get, attempt, refreshKey, skip, onStatusChange]);

  const loadMore = useCallback(() => {
    const cur = stateRef.current;
    if (cur.phase !== "ready" || !cur.chunked) return;
    const { loadedBytes, totalBytes, hasMore, loadingMore, reachedClientCap } = cur.chunked;
    if (!hasMore || loadingMore || reachedClientCap) return;
    const remainingBudget = TEXT_PREVIEW_CLIENT_MAX_BYTES - loadedBytes;
    if (remainingBudget <= 0) return;
    const nextCap = Math.min(TEXT_PREVIEW_CHUNK_BYTES, remainingBudget);
    const gen = generationRef.current;
    loadMoreControllerRef.current?.abort();
    const controller = new AbortController();
    loadMoreControllerRef.current = controller;
    setState((prev) =>
      prev.phase === "ready" && prev.chunked
        ? { ...prev, chunked: { ...prev.chunked, loadingMore: true, loadMoreError: null } }
        : prev,
    );
    void fetchSignedCapped(get, nextCap, {
      signal: controller.signal,
      truncate: true,
      offset: loadedBytes,
    })
      .then((res) => {
        if (controller.signal.aborted || gen !== generationRef.current) return;
        if (res.kind !== "ok") {
          setState((prev) =>
            prev.phase === "ready" && prev.chunked
              ? { ...prev, chunked: { ...prev.chunked, loadingMore: false, loadMoreError: "加载下一片失败，请重试或下载完整文件" } }
              : prev,
          );
          return;
        }
        const decoded = decodeUtf8Chunk(res.bytes, { trimTrailingIncomplete: res.hasMore });
        if (decoded === null) {
          setState((prev) =>
            prev.phase === "ready" && prev.chunked
              ? { ...prev, chunked: { ...prev.chunked, loadingMore: false, hasMore: false, loadMoreError: "后续内容包含二进制字节，请下载完整文件查看" } }
              : prev,
          );
          return;
        }
        const nextTotal = res.totalBytes ?? totalBytes;
        const nextLoaded = loadedBytes + decoded.consumedBytes;
        const nextHasMore =
          decoded.consumedBytes === 0
            ? false
            : nextTotal !== null
              ? nextLoaded < nextTotal
              : res.hasMore;
        setState((prev) => {
          if (prev.phase !== "ready" || !prev.chunked) return prev;
          return {
            ...prev,
            text: prev.text + decoded.text,
            chunked: {
              loadedBytes: nextLoaded,
              totalBytes: nextTotal,
              hasMore: nextHasMore,
              loadingMore: false,
              loadMoreError: null,
              reachedClientCap: nextLoaded >= TEXT_PREVIEW_CLIENT_MAX_BYTES,
            },
          };
        });
      })
      .catch((e: unknown) => {
        if (controller.signal.aborted || gen !== generationRef.current) return;
        const message = e instanceof Error ? e.message : String(e);
        setState((prev) =>
          prev.phase === "ready" && prev.chunked
            ? { ...prev, chunked: { ...prev.chunked, loadingMore: false, loadMoreError: message } }
            : prev,
        );
      });
  }, [get]);

  return { state, retry: () => setAttempt((n) => n + 1), loadMore };
}

function PreviewSkeleton() {
  return (
    <div className="space-y-2 px-5 py-5" data-testid="output-preview-loading">
      <Skeleton className="h-3 w-2/3" />
      <Skeleton className="h-3 w-5/6" />
      <Skeleton className="h-3 w-1/2" />
    </div>
  );
}

function Notice({
  title,
  hint,
  onRetry,
  onBackToList,
}: {
  title: string;
  hint?: string;
  onRetry?: () => void;
  onBackToList?: () => void;
}) {
  return (
    <div className="flex flex-col items-center gap-3 px-6 py-12 text-center text-meta text-muted" data-testid="output-preview-notice">
      <span className="oc-icon-badge flex size-10 items-center justify-center rounded-xl text-faint" aria-hidden>
        <AlertCircle size={18} strokeWidth={1.75} />
      </span>
      <div className="max-w-sm space-y-1">
        <p className="text-body font-medium text-fg">{title}</p>
        {hint && <p className="text-caption leading-relaxed text-muted">{hint}</p>}
      </div>
      {(onRetry || onBackToList) && (
        <div className="mt-1 flex flex-wrap items-center justify-center gap-2">
          {onRetry && (
            <button
              type="button"
              onClick={onRetry}
              className="oc-btn-tactile oc-btn-secondary-craft inline-flex min-h-8 items-center gap-1.5 rounded-full px-3.5 py-1.5 text-caption font-medium text-fg outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
            >
              <RotateCw size={12} aria-hidden />
              重试读取
            </button>
          )}
          {onBackToList && (
            <button
              type="button"
              onClick={onBackToList}
              className="oc-btn-tactile inline-flex min-h-8 items-center gap-1 rounded-full px-3.5 py-1.5 text-caption font-medium text-muted outline-none transition-colors hover:bg-hover hover:text-fg focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
            >
              <ChevronLeft size={13} aria-hidden />
              返回文件列表
            </button>
          )}
        </div>
      )}
    </div>
  );
}

const FRAME_CLASS = "block h-[min(68vh,640px)] w-full border-0 bg-white";

function ChunkBanner({
  meta,
  onLoadMore,
  onDownload,
  downloading,
  position,
}: {
  meta: ChunkedPreviewMeta;
  onLoadMore: () => void;
  onDownload: () => void;
  downloading: boolean;
  position: "top" | "bottom";
}) {
  const shown = formatBytes(meta.loadedBytes);
  const total = meta.totalBytes !== null ? `共 ${formatBytes(meta.totalBytes)}` : "大文件分片预览";
  const summary = meta.hasMore
    ? `当前仅显示前 ${shown}（${total}）`
    : `已显示全部内容（${shown}）`;
  return (
    <div
      className="flex flex-wrap items-center justify-between gap-2 border-y border-border/70 bg-surface-subtle/60 px-4 py-2 text-caption text-muted"
      data-testid={`output-preview-chunk-${position}`}
    >
      <div className="min-w-0 space-y-0.5">
        <span className="font-medium text-fg">{summary}</span>
        {meta.reachedClientCap && meta.hasMore && (
          <span className="ml-2 text-muted">已达在线预览上限 2 MB，请下载查看完整文件。</span>
        )}
        {meta.loadMoreError && (
          <p role="alert" className="text-danger">
            {meta.loadMoreError}
          </p>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {meta.hasMore && !meta.reachedClientCap && (
          <button
            type="button"
            disabled={meta.loadingMore}
            onClick={onLoadMore}
            data-testid={`output-preview-load-more-${position}`}
            className="oc-btn-tactile oc-btn-secondary-craft inline-flex min-h-8 items-center gap-1.5 rounded-full px-3 py-1 text-caption font-medium text-fg outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
          >
            {meta.loadingMore && <Loader2 size={12} className="animate-spin" aria-hidden />}
            {meta.loadingMore ? "正在加载下一片…" : "继续加载下一片（+200 KB）"}
          </button>
        )}
        <button
          type="button"
          disabled={downloading}
          onClick={onDownload}
          data-testid={`output-preview-download-${position}`}
          className="oc-btn-tactile inline-flex min-h-8 items-center gap-1.5 rounded-full px-3 py-1 text-caption font-medium text-accent outline-none transition-colors hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
        >
          <Download size={12} aria-hidden />
          {downloading ? "下载中…" : "下载完整文件"}
        </button>
      </div>
    </div>
  );
}

function TextBody({
  path,
  text,
  kind,
  name,
  view,
  chunked,
  onLoadMore,
  onDownload,
  downloading,
  onAnnotateToComposer,
}: {
  path: string;
  text: string;
  kind: OutputKind;
  name: string;
  view: PreviewView;
  chunked?: ChunkedPreviewMeta;
  onLoadMore?: () => void;
  onDownload?: () => void;
  downloading?: boolean;
  onAnnotateToComposer?: (draft: string) => void;
}) {
  if (chunked && onLoadMore && onDownload) {
    return (
      <div data-testid="output-preview-chunked">
        <ChunkBanner
          meta={chunked}
          onLoadMore={onLoadMore}
          onDownload={onDownload}
          downloading={Boolean(downloading)}
          position="top"
        />
        <pre className="overflow-auto whitespace-pre-wrap break-words px-4 py-3 font-mono text-xs leading-relaxed text-fg">
          {text}
        </pre>
        <ChunkBanner
          meta={chunked}
          onLoadMore={onLoadMore}
          onDownload={onDownload}
          downloading={Boolean(downloading)}
          position="bottom"
        />
      </div>
    );
  }
  if (view === "preview" && kind === "html") {
    // sandbox 不含 allow-same-origin:取不到父页 cookie / storage;CSP 放在第 0 个字节,模型的代码改不掉。
    return (
      <iframe
        sandbox="allow-scripts"
        srcDoc={wrapWithCspOnly(text)}
        title={`${name} 预览`}
        className={FRAME_CLASS}
        data-testid="output-preview-frame"
      />
    );
  }
  const meta = classifyDeliverable(path, text);
  if (
    view === "preview" &&
    (meta.format === "csv" ||
      meta.format === "tsv" ||
      meta.format === "markdown" ||
      meta.format === "markdown-slides")
  ) {
    return (
      <LazyBoundary fallback={<PreviewSkeleton />}>
        <DeliverableRichPreview
          path={path}
          name={name}
          text={text}
          meta={meta}
          onAnnotateToComposer={onAnnotateToComposer}
        />
      </LazyBoundary>
    );
  }
  if (text.length > CODE_HIGHLIGHT_MAX_CHARS) {
    return <pre className="overflow-auto px-4 py-3 font-mono text-xs text-fg">{text}</pre>;
  }
  const language =
    kind === "html" ? "html" : kind === "markdown" ? "markdown" : kind === "text" ? "text" : codeLanguageOf(name);
  return (
    <div className="px-3 py-1 [&_pre]:my-2" data-testid="output-preview-source">
      <Markdown readOnly autoDetectCode={false}>
        {fenceCode(text, language)}
      </Markdown>
    </div>
  );
}

export function FilePreview({
  path,
  name,
  kind,
  replayed,
  refreshKey = "",
  view,
  onAnnotateToComposer,
  onBackToList,
  onStatusChange,
}: {
  path: string;
  name: string;
  kind: OutputKind;
  /** 会话回放出的全文;null = 回放不出来,读容器文件。 */
  replayed: string | null;
  /** 动过这个文件的工具行的指纹;变了就重读容器文件(只在回放不出来、走读文件时有意义)。 */
  refreshKey?: string;
  view: PreviewView;
  /** 可选：批注回填至 Composer 输入框的回调。 */
  onAnnotateToComposer?: (draft: string) => void;
  /** 可选：多文件模式下，读取失败时提供「返回文件列表」快捷入口。 */
  onBackToList?: () => void;
  /** 可选：向外同步读取状态，读取失败时自动隐藏底部「批注修改」。 */
  onStatusChange?: (status: FilePreviewStatus) => void;
}) {
  const staticMeta = classifyDeliverable(path, replayed);
  const directRich = view === "preview" && (staticMeta.isBinaryOffice || staticMeta.format === "pdf");
  const { state, retry, loadMore } = useFileText(path, replayed, refreshKey, directRich, onStatusChange);
  const download = useSignedDownload(path, name);

  if (directRich) {
    return (
      <LazyBoundary fallback={<PreviewSkeleton />}>
        <DeliverableRichPreview
          path={path}
          name={name}
          meta={staticMeta}
          onAnnotateToComposer={onAnnotateToComposer}
          onBackToList={onBackToList}
          onPreviewError={onStatusChange ? (failed) => onStatusChange(failed ? "error" : "ready") : undefined}
        />
      </LazyBoundary>
    );
  }

  if (state.phase === "loading") {
    return <PreviewSkeleton />;
  }
  if (state.phase === "too-large") {
    return <Notice title="文件超过 1 MB，暂不支持在线预览" hint="可以下载到本地查看完整内容。" onBackToList={onBackToList} />;
  }
  if (state.phase === "binary") {
    return <Notice title="这不是文本文件，暂不支持在线预览" hint="可以下载到本地打开查看。" onBackToList={onBackToList} />;
  }
  if (state.phase === "failed") {
    return (
      <Notice
        title="没能读取这个文件"
        hint="文件可能已被移动、删除，或不在当前容器工作区内。"
        onRetry={retry}
        onBackToList={onBackToList}
      />
    );
  }
  return (
    <TextBody
      path={path}
      text={state.text}
      kind={kind}
      name={name}
      view={view}
      chunked={state.chunked}
      onLoadMore={loadMore}
      onDownload={() => void download.start()}
      downloading={download.state.phase === "downloading"}
      onAnnotateToComposer={onAnnotateToComposer}
    />
  );
}

export function MediaPreview({ src, kind, name }: { src: string; kind: "image" | "video" | "audio"; name: string }) {
  if (kind === "video") return <SignedVideo src={src} controls className="block max-h-[68vh] w-full bg-black" />;
  if (kind === "audio") {
    return (
      <div className="px-5 py-6">
        <SignedAudio src={src} controls className="w-full" />
      </div>
    );
  }
  return (
    <div
      className="oc-surface-recessed flex justify-center p-4 [&_img]:max-h-[64vh] [&_img]:rounded-lg [&_img]:object-contain [&_img]:shadow-soft"
      data-testid="output-preview-image"
    >
      <SignedImg src={src} alt={name} className="max-h-[64vh] w-auto rounded-lg object-contain shadow-soft" />
    </div>
  );
}
