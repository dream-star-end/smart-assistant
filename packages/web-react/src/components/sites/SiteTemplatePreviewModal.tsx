import {
  ArrowUpRight,
  ExternalLink,
  Monitor,
  RotateCw,
  Smartphone,
  Sparkles,
  X,
} from "lucide-react";
import { type FormEvent, useCallback, useEffect, useState } from "react";
import {
  SITE_TEMPLATE_IFRAME_SANDBOX,
  type SiteTemplateItem,
  buildSiteTemplatePrompt,
} from "../../lib/siteTemplates";
import { cn } from "../../lib/utils";
import { Button, IconButton, Modal, Skeleton } from "../ui";

type PreviewViewport = "desktop" | "mobile";

export interface SiteTemplatePreviewModalProps {
  template: SiteTemplateItem | null;
  onClose: () => void;
  onCreateFromTemplate: (prompt: string) => void;
}

export function SiteTemplatePreviewModal({
  template,
  onClose,
  onCreateFromTemplate,
}: SiteTemplatePreviewModalProps) {
  const [viewport, setViewport] = useState<PreviewViewport>("desktop");
  const [reloadKey, setReloadKey] = useState(0);
  const [iframeLoaded, setIframeLoaded] = useState(false);
  const [customNote, setCustomNote] = useState("");
  const templateId = template?.id ?? null;

  useEffect(() => {
    if (!templateId) return;
    setViewport("desktop");
    setReloadKey(0);
    setIframeLoaded(false);
    setCustomNote("");
  }, [templateId]);

  const handleReload = useCallback(() => {
    setIframeLoaded(false);
    setReloadKey((k) => k + 1);
  }, []);

  const handleCreate = useCallback(
    (e?: FormEvent) => {
      e?.preventDefault();
      if (!template) return;
      const prompt = buildSiteTemplatePrompt(template, customNote);
      onCreateFromTemplate(prompt);
      onClose();
    },
    [customNote, onClose, onCreateFromTemplate, template],
  );

  return (
    <Modal
      open={Boolean(template)}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      mobile="none"
      hideClose
      srTitle={template ? `${template.title} 实景交互预览` : "模板实景交互预览"}
      className="inset-0 max-w-none rounded-none border-0 bg-elevated shadow-float sm:inset-5 sm:rounded-2xl sm:border sm:border-border md:inset-6"
      bodyClassName="flex min-h-0 flex-1 flex-col overflow-hidden p-0"
    >
      {template && (
        <div
          data-testid="site-template-preview-modal"
          className="flex h-full min-h-0 flex-col overflow-hidden"
        >
          {/* 顶栏 Chrome */}
          <header className="flex shrink-0 items-center justify-between gap-3 border-b border-border bg-elevated px-3.5 py-2.5 sm:px-5">
            {/* 左：标题 + 风格胶囊 + MIT 开源出处 */}
            <div className="flex min-w-0 items-center gap-2">
              <h2 className="truncate text-title font-semibold text-fg">{template.title}</h2>
              <span className="hidden shrink-0 rounded-full border border-border/80 bg-bg px-2.5 py-0.5 text-micro font-medium text-muted sm:inline-flex">
                {template.styleLabel}
              </span>
              <a
                href={template.sourceUrl}
                target="_blank"
                rel="noopener noreferrer"
                data-testid="template-preview-source-link"
                title={`基于开源项目 ${template.sourceRepo} (${template.license} 协议) 清洗与中文化`}
                className="hidden shrink-0 items-center gap-1 rounded-full border border-border/70 bg-bg/80 px-2.5 py-0.5 text-micro font-medium text-muted transition-colors hover:border-border hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring xl:inline-flex"
              >
                <span>{template.license}</span>
                <span aria-hidden="true">·</span>
                <span>{template.sourceRepo}</span>
              </a>
            </div>

            {/* 中：桌面/手机视口切换 + 刷新 + 新标签打开（窄屏保留紧凑图标） */}
            <div className="flex shrink-0 items-center gap-1 sm:gap-1.5">
              <fieldset
                aria-label="预览设备切换"
                className="oc-surface-recessed m-0 inline-flex items-center gap-0.5 rounded-lg border-0 p-0.5"
              >
                <button
                  type="button"
                  aria-label="桌面视图"
                  aria-pressed={viewport === "desktop"}
                  data-testid="template-preview-viewport-desktop"
                  onClick={() => setViewport("desktop")}
                  className={cn(
                    "inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-caption transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:px-2.5",
                    viewport === "desktop"
                      ? "oc-segmented-thumb font-medium text-fg"
                      : "text-muted hover:text-fg",
                  )}
                >
                  <Monitor size={13} aria-hidden="true" />
                  <span className="hidden sm:inline">桌面</span>
                </button>
                <button
                  type="button"
                  aria-label="手机视图"
                  aria-pressed={viewport === "mobile"}
                  data-testid="template-preview-viewport-mobile"
                  onClick={() => setViewport("mobile")}
                  className={cn(
                    "inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-caption transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:px-2.5",
                    viewport === "mobile"
                      ? "oc-segmented-thumb font-medium text-fg"
                      : "text-muted hover:text-fg",
                  )}
                >
                  <Smartphone size={13} aria-hidden="true" />
                  <span className="hidden sm:inline">手机</span>
                </button>
              </fieldset>

              <IconButton
                type="button"
                variant="ghost"
                size="sm"
                shape="square"
                aria-label="重新加载预览"
                title="重新加载预览"
                onClick={handleReload}
                className="size-8 rounded-lg"
              >
                <RotateCw size={14} aria-hidden="true" />
              </IconButton>

              <a
                href={template.previewPath}
                target="_blank"
                rel="noopener noreferrer"
                aria-label="在新标签页打开预览"
                title="在新标签页打开"
                className="oc-icon-btn-tactile inline-flex size-8 items-center justify-center rounded-lg text-muted transition-colors hover:bg-hover hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <ExternalLink size={14} aria-hidden="true" />
              </a>
            </div>

            {/* 右：做个同款主按钮 + 关闭 */}
            <div className="flex shrink-0 items-center gap-2">
              <Button
                variant="primary"
                size="sm"
                data-testid="template-preview-top-create"
                onClick={() => handleCreate()}
                className="gap-1.5"
              >
                <Sparkles size={13} aria-hidden="true" />
                <span>做个同款</span>
              </Button>
              <IconButton
                type="button"
                variant="ghost"
                size="sm"
                shape="square"
                aria-label="关闭预览"
                title="关闭预览"
                onClick={onClose}
                className="size-8 rounded-lg"
              >
                <X size={16} aria-hidden="true" />
              </IconButton>
            </div>
          </header>

          {/* 中央真实预览舞台 */}
          <div
            data-testid="template-preview-stage"
            data-viewport={viewport}
            className={cn(
              "relative min-h-0 flex-1 overflow-hidden bg-bg",
              viewport === "mobile" && "flex items-center justify-center overflow-auto p-4 sm:p-6",
            )}
          >
            <div
              className={cn(
                "relative overflow-hidden bg-surface transition-all duration-300 ease-standard",
                viewport === "desktop"
                  ? "h-full w-full"
                  : "h-[min(780px,100%)] w-[390px] max-w-full rounded-xl2 border-8 border-fg/15 shadow-float",
              )}
            >
              {!iframeLoaded && (
                <div
                  aria-live="polite"
                  className="pointer-events-none absolute inset-0 z-10 flex flex-col items-center justify-center gap-3 bg-surface/95 px-6 text-center backdrop-blur-xs"
                >
                  <div className="flex w-full max-w-sm flex-col gap-2.5">
                    <Skeleton className="mx-auto h-4 w-32 rounded-full" />
                    <Skeleton className="h-24 w-full rounded-xl" />
                    <div className="grid grid-cols-3 gap-2">
                      <Skeleton className="h-12 rounded-lg" />
                      <Skeleton className="h-12 rounded-lg" />
                      <Skeleton className="h-12 rounded-lg" />
                    </div>
                  </div>
                  <p className="text-caption text-muted">正在加载实景交互样板…</p>
                </div>
              )}

              <iframe
                key={`${template.id}-${reloadKey}`}
                src={template.previewPath}
                title={`${template.title} 实景交互预览`}
                sandbox={SITE_TEMPLATE_IFRAME_SANDBOX}
                referrerPolicy="no-referrer"
                onLoad={() => setIframeLoaded(true)}
                className="h-full w-full border-0 bg-white"
              />
            </div>
          </div>

          {/* 底部定制条 */}
          <footer className="flex shrink-0 flex-col gap-2.5 border-t border-border bg-elevated px-3.5 py-3 sm:px-5 lg:flex-row lg:items-center lg:justify-between lg:gap-4">
            <div className="hidden shrink-0 flex-wrap items-center gap-1.5 lg:flex">
              {template.highlights.map((feature) => (
                <span
                  key={feature}
                  className="inline-flex items-center rounded-full border border-border/80 bg-bg px-2.5 py-0.5 text-micro font-medium text-muted"
                >
                  {feature}
                </span>
              ))}
            </div>

            <form
              onSubmit={handleCreate}
              className="flex min-w-0 flex-1 items-center gap-2 lg:max-w-2xl"
            >
              <input
                type="text"
                value={customNote}
                onChange={(e) => setCustomNote(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    handleCreate();
                  }
                }}
                placeholder="想改换行业或配色？例如：改成杭州精品咖啡馆，直接点「做个同款」…"
                aria-label="自定义改造要求"
                className="oc-field-control h-9 min-w-0 flex-1 rounded-xl border border-border-control/35 bg-surface px-3.5 text-body text-fg outline-none placeholder:text-faint focus:border-accent focus-visible:ring-2 focus-visible:ring-ring/20"
              />
              <Button
                type="submit"
                variant="primary"
                size="sm"
                data-testid="template-preview-bottom-create"
                className="h-9 shrink-0 gap-1.5 px-3.5"
              >
                <span>做个同款</span>
                <ArrowUpRight size={14} aria-hidden="true" />
              </Button>
            </form>
          </footer>
        </div>
      )}
    </Modal>
  );
}
