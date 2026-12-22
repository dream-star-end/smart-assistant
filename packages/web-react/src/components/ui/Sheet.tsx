import * as RD from "@radix-ui/react-dialog";
import { cva } from "class-variance-authority";
import { X } from "lucide-react";
import { type CSSProperties, type ReactNode, useCallback, useRef } from "react";
import { cn } from "../../lib/utils";
import { revealFocusedElement } from "./a11y";
import { IconButton } from "./IconButton";
import { useModalStackRegistration } from "./Modal";
import { guardSelectPortalOutside } from "./selectPortal";
import { useSheetSwipeDismiss } from "./useSheetSwipeDismiss";

/**
 * 抽屉方向。left / right = 侧边栏(存量);bottom = 贴底抽屉。
 */
export type SheetSide = "left" | "right" | "bottom";

const sheetVariants = cva(
  "fixed z-[var(--z-drawer)] flex flex-col bg-sidebar shadow-float outline-none",
  {
    variants: {
      side: {
        left: "inset-y-0 left-0 w-[19rem] max-w-[84vw] border-r border-border pl-[env(safe-area-inset-left)] pt-[env(safe-area-inset-top)] [--oc-sheet-safe-t:0px] data-[state=open]:oc-sheet-in-left data-[state=closed]:oc-sheet-out-left",
        right:
          "inset-y-0 right-0 w-[19rem] max-w-[84vw] border-l border-border pr-[env(safe-area-inset-right)] pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] [--oc-sheet-safe-t:0px] data-[state=open]:oc-sheet-in-right data-[state=closed]:oc-sheet-out-right",
        bottom:
          "oc-surface-popover inset-x-0 bottom-0 max-h-[calc(var(--oc-visual-height,100dvh)-24px)] w-full overflow-y-auto overscroll-contain rounded-t-2xl border-t border-border bg-elevated pb-[env(safe-area-inset-bottom)] [--oc-sheet-safe-b:0px] data-[state=open]:oc-sheet-in-bottom data-[state=closed]:oc-sheet-out-bottom",
      },
    },
    defaultVariants: { side: "left" },
  },
);

function hasCustomMaxHeight(className?: string): boolean {
  if (!className) return false;
  return /(?:^|\s)max-h-/.test(className) || /\bmodel-picker-sheet\b/.test(className);
}

/**
 * 侧边 / 贴底抽屉。基于 Radix Dialog,用于移动端导航、侧栏与贴底面板。
 * 贴底抽屉（side="bottom"）支持顶部抓握条及正文顶部平滑下滑关闭手势，
 * 左侧 / 右侧抽屉支持跟手水平滑出关闭手势，且均支持 --oc-visual-height 软键盘避让。
 */
export function Sheet({
  open,
  onOpenChange,
  side = "left",
  srTitle = "侧边面板",
  className,
  overlayClassName,
  closeButton = false,
  closeLabel = "关闭",
  swipeToDismiss,
  hideHandle = false,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  side?: SheetSide;
  srTitle?: string;
  className?: string;
  /** 遮罩附加类。窄屏专属抽屉应传 md:hidden,避免移动→桌面 resize 后遮罩残留挡屏。 */
  overlayClassName?: string;
  closeButton?: boolean;
  closeLabel?: string;
  /** 是否启用跟手滑关手势（默认左/右/底抽屉均开启）。 */
  swipeToDismiss?: boolean;
  /** 隐藏贴底抽屉顶部的视觉抓握条（如全屏展开态）。 */
  hideHandle?: boolean;
  children?: ReactNode;
}) {
  const canSwipe = swipeToDismiss ?? true;
  useModalStackRegistration(open);
  const contentRef = useRef<HTMLDivElement>(null);
  const handleDismiss = useCallback(() => onOpenChange(false), [onOpenChange]);
  const direction = side === "bottom" ? "down" : side;

  const { dragging, dragStyle, handlePointerDown, handleTouchStart } = useSheetSwipeDismiss({
    enabled: canSwipe,
    open,
    direction,
    contentRef,
    onDismiss: handleDismiss,
  });

  const visualStyle: CSSProperties | undefined =
    side === "bottom"
      ? !hasCustomMaxHeight(className)
        ? { maxHeight: "min(85dvh, calc(var(--oc-visual-height, 100dvh) - 24px))" }
        : undefined
      : {
          top: "var(--oc-visual-offset-top, 0px)",
          height: "var(--oc-visual-height, 100dvh)",
          bottom: "auto",
        };

  const contentStyle: CSSProperties | undefined =
    dragStyle || visualStyle
      ? {
          ...visualStyle,
          ...dragStyle,
        }
      : undefined;

  return (
    <RD.Root open={open} onOpenChange={onOpenChange}>
      <RD.Portal>
        <RD.Overlay
          className={cn(
            "fixed inset-0 z-[var(--z-drawer)] bg-black/40 backdrop-blur-sm data-[state=open]:animate-fade",
            overlayClassName,
          )}
        />
        <RD.Content
          ref={contentRef}
          aria-describedby={undefined}
          onPointerDownOutside={guardSelectPortalOutside()}
          onFocusOutside={guardSelectPortalOutside()}
          onInteractOutside={guardSelectPortalOutside()}
          onFocusCapture={revealFocusedElement}
          onPointerDown={canSwipe ? handlePointerDown : undefined}
          onTouchStart={canSwipe ? handleTouchStart : undefined}
          style={contentStyle}
          data-dragging={dragging ? "true" : undefined}
          className={cn(sheetVariants({ side }), className)}
        >
          <RD.Title className="sr-only text-ellipsis">{srTitle}</RD.Title>
          {closeButton && (
            <RD.Close asChild>
              <IconButton
                aria-label={closeLabel}
                title={closeLabel}
                className={cn(
                  "absolute right-2 z-10",
                  side === "bottom" ? "top-2" : "top-[calc(0.5rem+env(safe-area-inset-top,0px))]",
                )}
              >
                <X size={18} />
              </IconButton>
            </RD.Close>
          )}
          {side === "bottom" && !hideHandle && (
            <div
              aria-hidden
              data-testid="sheet-drag-handle"
              className={cn(
                "flex w-full shrink-0 items-center justify-center pt-2.5 pb-1.5",
                canSwipe && "cursor-grab touch-none select-none active:cursor-grabbing",
              )}
            >
              <span className="h-1 w-10 rounded-full bg-border-strong/80" />
            </div>
          )}
          {children}
        </RD.Content>
      </RD.Portal>
    </RD.Root>
  );
}
