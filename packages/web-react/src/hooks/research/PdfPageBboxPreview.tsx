/**
 * 真实 PDF 原文页 + 归一化 bbox 高亮叠加渲染器（按需懒加载 pdfjs-dist）。
 *
 * 设计约束：
 *   - 静态字面量 dynamic import `import("pdfjs-dist")`（守 commit 079482c86 与首屏预算）；
 *   - 全部高亮颜色走语义 CSS 变量（`var(--accent)`），零 rawColor；
 *   - 无 PDF / 下载失败 / pdfjs 渲染异常时自动无缝回落传入的 `fallback`（即 `PageBboxPreview`）。
 */
import { type ReactNode, useEffect, useRef, useState } from "react";
import { fetchResearchDocumentPdf } from "../../lib/api/wave4Api";
import type { AuthSession } from "../../lib/types";
import { Skeleton } from "../../components/ui";

const PDF_CACHE_CAPACITY = 4;
const pdfBytesCache = new Map<string, ArrayBuffer>();

function getCachedPdfBytes(docId: string): ArrayBuffer | undefined {
  const hit = pdfBytesCache.get(docId);
  if (!hit) return undefined;
  pdfBytesCache.delete(docId);
  pdfBytesCache.set(docId, hit);
  return hit;
}

function setCachedPdfBytes(docId: string, buf: ArrayBuffer): void {
  if (pdfBytesCache.size >= PDF_CACHE_CAPACITY) {
    const oldest = pdfBytesCache.keys().next().value;
    if (oldest !== undefined) pdfBytesCache.delete(oldest);
  }
  pdfBytesCache.set(docId, buf);
}

/** 仅测试清理用。 */
export function clearResearchPdfCacheForTest(): void {
  pdfBytesCache.clear();
}

function clampUnit(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.min(1, Math.max(0, v));
}

function pct(n: number): string {
  return `${Math.round(n * 100)}%`;
}

export interface PdfPageBboxPreviewProps {
  auth: AuthSession | null;
  docId: string;
  page: number;
  bbox?: [number, number, number, number] | null;
  pdfAvailable?: boolean;
  fallback: ReactNode;
}

type RenderStatus =
  | { kind: "fallback" }
  | { kind: "loading" }
  | { kind: "ready"; aspectRatio: number; totalPages: number };

let workerConfigured = false;

async function loadPdfjs() {
  // 必须使用静态字符串字面量（守 selfhost bundle guard，见 commit 079482c86）
  const pdfjs = await import("pdfjs-dist");
  if (!workerConfigured && pdfjs.GlobalWorkerOptions) {
    try {
      const workerMod = await import("pdfjs-dist/build/pdf.worker.min.mjs?url");
      if (typeof workerMod.default === "string" && workerMod.default) {
        pdfjs.GlobalWorkerOptions.workerSrc = workerMod.default;
      }
    } catch {
      // Worker URL 不可用时允许 pdfjs 走内联 fake worker 或回落示意预览
    }
    workerConfigured = true;
  }
  return pdfjs;
}

export function PdfPageBboxPreview({
  auth,
  docId,
  page,
  bbox,
  pdfAvailable,
  fallback,
}: PdfPageBboxPreviewProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [status, setStatus] = useState<RenderStatus>(
    pdfAvailable && auth && page >= 1 ? { kind: "loading" } : { kind: "fallback" },
  );

  useEffect(() => {
    if (!pdfAvailable || !auth || !docId || page < 1) {
      setStatus({ kind: "fallback" });
      return;
    }

    let cancelled = false;
    const controller = new AbortController();
    let pdfDoc: { destroy?: () => Promise<void> | void } | null = null;
    let renderTask: { cancel?: () => void; promise: Promise<unknown> } | null = null;

    setStatus({ kind: "loading" });

    (async () => {
      try {
        let bytes = getCachedPdfBytes(docId);
        if (!bytes) {
          bytes = await fetchResearchDocumentPdf(auth, docId, { signal: controller.signal });
          if (cancelled) return;
          setCachedPdfBytes(docId, bytes);
        }

        const pdfjs = await loadPdfjs();
        if (cancelled) return;

        const loadingTask = pdfjs.getDocument({
          data: new Uint8Array(bytes.slice(0)),
          isEvalSupported: false,
          useSystemFonts: true,
        });
        const doc = await loadingTask.promise;
        pdfDoc = doc;
        if (cancelled) {
          await doc.destroy?.();
          return;
        }

        const safePage = Math.min(Math.max(1, Math.floor(page)), Math.max(1, doc.numPages));
        const pdfPage = await doc.getPage(safePage);
        if (cancelled) {
          pdfPage.cleanup?.();
          await doc.destroy?.();
          return;
        }

        const baseViewport = pdfPage.getViewport({ scale: 1 });
        const targetCssWidth = 420;
        const cssScale = baseViewport.width > 0 ? targetCssWidth / baseViewport.width : 1;
        const dpr = typeof window !== "undefined" ? Math.min(window.devicePixelRatio || 1, 2) : 1;
        const viewport = pdfPage.getViewport({ scale: cssScale * dpr });
        const aspectRatio =
          baseViewport.width > 0 && baseViewport.height > 0
            ? baseViewport.width / baseViewport.height
            : 100 / 141;

        const canvas = canvasRef.current;
        const ctx = canvas?.getContext("2d");
        if (!canvas || !ctx) {
          pdfPage.cleanup?.();
          if (!cancelled) setStatus({ kind: "fallback" });
          return;
        }

        canvas.width = Math.max(1, Math.round(viewport.width));
        canvas.height = Math.max(1, Math.round(viewport.height));

        renderTask = pdfPage.render({
          canvasContext: ctx,
          canvas,
          viewport,
        });
        await renderTask.promise;
        pdfPage.cleanup?.();
        if (!cancelled) {
          setStatus({ kind: "ready", aspectRatio, totalPages: doc.numPages });
        }
      } catch {
        if (!cancelled) setStatus({ kind: "fallback" });
      }
    })();

    return () => {
      cancelled = true;
      controller.abort();
      try {
        renderTask?.cancel?.();
      } catch {
        // ignore cancel error
      }
      if (pdfDoc?.destroy) {
        Promise.resolve(pdfDoc.destroy()).catch(() => {});
      }
    };
  }, [auth, docId, page, pdfAvailable]);

  if (status.kind === "fallback") {
    return <>{fallback}</>;
  }

  const coords = bbox
    ? {
        x0: clampUnit(Math.min(bbox[0], bbox[2])),
        y0: clampUnit(Math.min(bbox[1], bbox[3])),
        x1: clampUnit(Math.max(bbox[0], bbox[2])),
        y1: clampUnit(Math.max(bbox[1], bbox[3])),
      }
    : null;

  return (
    <section
      aria-label="原文 PDF 页内坐标定位"
      data-testid="citation-pdf-page-preview"
      className="rounded-xl border border-border bg-bg p-3"
    >
      <div className="mb-2 flex items-center justify-between gap-2">
        <span className="text-caption font-medium text-muted">
          PDF 原文页预览{status.kind === "ready" ? `（共 ${status.totalPages} 页）` : ""}
        </span>
        <span
          data-testid="citation-bbox-coords"
          className="font-mono text-micro text-faint tabular-nums"
        >
          {coords
            ? `第 ${page} 页 · X ${pct(coords.x0)}–${pct(coords.x1)} · Y ${pct(coords.y0)}–${pct(coords.y1)}`
            : `第 ${page} 页`}
        </span>
      </div>

      {status.kind === "loading" && (
        <div className="space-y-2 rounded-lg border border-border bg-surface p-3">
          <Skeleton className="h-40 w-full rounded-md" />
          <div className="text-center text-micro text-faint">正在加载原文 PDF 第 {page} 页…</div>
        </div>
      )}
      <div
        className={
          status.kind === "ready"
            ? "relative mx-auto w-full max-w-md overflow-hidden rounded-lg border border-border bg-surface shadow-soft"
            : "hidden"
        }
        style={status.kind === "ready" ? { aspectRatio: String(status.aspectRatio) } : undefined}
      >
        <canvas
          ref={canvasRef}
          data-testid={status.kind === "ready" ? "citation-pdf-canvas" : undefined}
          className="block size-full"
        />
        {status.kind === "ready" && coords && (
          <svg
            viewBox="0 0 100 100"
            preserveAspectRatio="none"
            role="img"
            aria-label={`第 ${page} 页引文坐标高亮区域`}
            className="pointer-events-none absolute inset-0 size-full"
          >
            <rect
              data-testid="citation-bbox-rect"
              x={Number((coords.x0 * 100).toFixed(2))}
              y={Number((coords.y0 * 100).toFixed(2))}
              width={Number(Math.max(1.5, (coords.x1 - coords.x0) * 100).toFixed(2))}
              height={Number(Math.max(1.5, (coords.y1 - coords.y0) * 100).toFixed(2))}
              rx={0.6}
              fill="var(--accent)"
              fillOpacity={0.22}
              stroke="var(--accent)"
              strokeWidth={0.55}
            />
          </svg>
        )}
      </div>
    </section>
  );
}
