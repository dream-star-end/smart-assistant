import * as Dialog from "@radix-ui/react-dialog";
import { X } from "lucide-react";
import { useImageViewerZoom } from "../hooks/useImageViewer";
import { cn } from "../lib/utils";

export default function ComposerImageLightbox({
  preview,
  onClose,
}: {
  preview: { url: string; name: string };
  onClose: () => void;
}) {
  const {
    zoom,
    dragging,
    dismissOffsetY,
    resetZoom,
    zoomIn,
    toggleDoubleClickZoom,
    handleStageWheel,
    handleStagePointerDown,
    handleStagePointerMove,
    handleStagePointerEnd,
  } = useImageViewerZoom(preview.url, "view", true, { onSwipeDismiss: onClose });

  const dismissOpacity = dismissOffsetY > 0 ? Math.max(0.35, 1 - dismissOffsetY / 320) : 1;

  return (
    <Dialog.Root open onOpenChange={(o) => !o && onClose()}>
      <Dialog.Portal>
        <Dialog.Overlay
          style={{ opacity: dismissOpacity }}
          className="fixed inset-0 z-[var(--z-viewer)] bg-black/85 backdrop-blur-sm data-[state=open]:animate-fade"
        />
        <Dialog.Content
          aria-describedby={undefined}
          className="dark fixed inset-0 z-[var(--z-viewer)] flex h-[100dvh] w-[100dvw] flex-col focus:outline-none"
        >
          <Dialog.Title className="sr-only">{preview.name || "图片预览"}</Dialog.Title>
          <div className="pointer-events-none flex shrink-0 items-center justify-end px-4 pt-[max(1rem,env(safe-area-inset-top))]">
            <Dialog.Close asChild>
              <button
                type="button"
                aria-label="关闭预览"
                title="关闭预览"
                className="pointer-events-auto oc-surface-glass oc-btn-tactile flex size-11 items-center justify-center rounded-full text-fg outline-none hover:text-accent focus-visible:ring-2 focus-visible:ring-ring"
              >
                <X size={18} strokeWidth={1.75} />
              </button>
            </Dialog.Close>
          </div>
          <div
            data-testid="composer-lightbox-stage"
            onWheel={handleStageWheel}
            onPointerDown={handleStagePointerDown}
            onPointerMove={handleStagePointerMove}
            onPointerUp={handleStagePointerEnd}
            onPointerCancel={handleStagePointerEnd}
            className={cn(
              "relative flex min-h-0 flex-1 touch-none items-center justify-center overflow-hidden px-4 pb-[max(1.5rem,env(safe-area-inset-bottom))]",
              zoom.scale > 1.02
                ? dragging
                  ? "cursor-grabbing"
                  : "cursor-grab"
                : "cursor-zoom-in",
            )}
          >
            <img
              src={preview.url}
              alt={preview.name}
              draggable={false}
              onDoubleClick={toggleDoubleClickZoom}
              style={{
                transform: `translate3d(${zoom.x}px, ${zoom.y + dismissOffsetY}px, 0) scale(${zoom.scale})`,
                opacity: dismissOpacity,
              }}
              className={cn(
                "max-h-full max-w-full origin-center rounded-lg object-contain ring-1 ring-white/15 shadow-float",
                !dragging && "transition-transform duration-150 ease-out",
              )}
            />
            <button
              type="button"
              data-testid="composer-lightbox-zoom-pill"
              aria-label={zoom.scale > 1.02 ? "还原图片缩放" : "缩放比例 100%，点击放大"}
              title={zoom.scale > 1.02 ? "点击还原 100%（也可双击或双指缩放）" : "双击、双指捏合或滚轮可缩放"}
              onClick={(e) => {
                e.stopPropagation();
                if (zoom.scale > 1.02) resetZoom();
                else zoomIn();
              }}
              className={cn(
                "oc-spring-press absolute bottom-[max(1rem,env(safe-area-inset-bottom))] left-1/2 z-20 inline-flex -translate-x-1/2 items-center gap-1.5 rounded-full border px-3 py-1 text-caption font-medium tabular-nums outline-none backdrop-blur transition-colors focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11",
                zoom.scale > 1.02
                  ? "border-accent/45 bg-elevated/90 text-fg hover:bg-elevated"
                  : "border-white/10 bg-surface/75 text-muted hover:border-white/20 hover:text-fg",
              )}
            >
              <span>{Math.round(zoom.scale * 100)}%</span>
              {zoom.scale > 1.02 && (
                <>
                  <span aria-hidden className="text-white/25">
                    ·
                  </span>
                  <span className="text-accent">还原</span>
                </>
              )}
            </button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
