import { ChevronLeft, Download, ExternalLink, FileText, RotateCw } from "lucide-react";
import { useEffect, useState } from "react";
import { cn } from "../../lib/utils";
import { PDF_PREVIEW_MAX_BYTES, fetchSignedCapped, looksLikePdf } from "../../lib/chat/outputPreview";
import { Button, Skeleton, Spinner } from "../../components/ui";
import { AtelierIcon } from "../../components/ui/AtelierIcons";
import { type SignedDownloadSlot, useFreshSignedUrl, useSignedDownload } from "../useSignedMedia";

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

export function PdfPreviewView({
  path,
  name,
  compact = false,
  downloadSlot,
  onDispatchPrompt,
  onBackToList,
  onErrorChange,
}: {
  path: string;
  name: string;
  compact?: boolean;
  downloadSlot?: SignedDownloadSlot;
  onDispatchPrompt?: (prompt: string, label?: string) => Promise<boolean>;
  onBackToList?: () => void;
  onErrorChange?: (failed: boolean) => void;
}) {
  const isContainerFile = path.startsWith("/");
  const { get } = useFreshSignedUrl(isContainerFile ? path : null);
  const { state: dlState, start: startDownload } = useSignedDownload(isContainerFile ? path : null, name, downloadSlot);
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
        {!state.retryable && onDispatchPrompt && (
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
