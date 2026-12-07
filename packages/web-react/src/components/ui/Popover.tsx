import * as RP from "@radix-ui/react-popover";
import { type ComponentPropsWithoutRef, type ComponentRef, forwardRef } from "react";
import { cn } from "../../lib/utils";
import { guardSelectPortalOutside } from "./selectPortal";

/**
 * 轻量 Popover 原语(radix)。与 DropdownMenuContent 同一套 surface token
 * (border-border/bg-elevated/shadow-pop),用于「点开看一段说明 + 一个操作」
 * 这类非菜单、非 modal 的浮层(如顶栏团队模式 chip 的说明气泡)。
 */
export const Popover = RP.Root;
export const PopoverTrigger = RP.Trigger;

export const PopoverContent = forwardRef<
  ComponentRef<typeof RP.Content>,
  ComponentPropsWithoutRef<typeof RP.Content>
>(
  (
    {
      className,
      align = "start",
      sideOffset = 6,
      onPointerDownOutside,
      onFocusOutside,
      onInteractOutside,
      ...props
    },
    ref,
  ) => (
    <RP.Portal>
      <RP.Content
        ref={ref}
        align={align}
        sideOffset={sideOffset}
        onPointerDownOutside={guardSelectPortalOutside(onPointerDownOutside)}
        onFocusOutside={guardSelectPortalOutside(onFocusOutside)}
        onInteractOutside={guardSelectPortalOutside(onInteractOutside)}
        className={cn(
          "oc-surface-popover z-[var(--z-popover-portal)] w-72 rounded-xl p-3.5 text-fg outline-none",
          "origin-[var(--radix-popper-transform-origin)] data-[state=open]:animate-pop data-[state=closed]:oc-pop-out",
          className,
        )}
        {...props}
      />
    </RP.Portal>
  ),
);
PopoverContent.displayName = "PopoverContent";
