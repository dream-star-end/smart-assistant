import * as RD from "@radix-ui/react-dropdown-menu";
import { ChevronRight } from "lucide-react";
import {
  type ComponentPropsWithoutRef,
  type ComponentRef,
  type ForwardedRef,
  createContext,
  forwardRef,
  useCallback,
  useContext,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { cn } from "../../lib/utils";
import { guardSelectPortalOutside } from "./selectPortal";

export const DropdownMenu = RD.Root;
export const DropdownMenuTrigger = RD.Trigger;
export const DropdownMenuGroup = RD.Group;

const DEFAULT_DROPDOWN_MAX_H =
  "max-h-[min(80dvh,var(--radix-dropdown-menu-content-available-height))]";
const hasUnprefixedMaxH = (className?: string) =>
  typeof className === "string" && /(?:^|\s)max-h-/.test(className);

const COMPACT_SUBMENU_QUERY = "(max-width: 639px)";
const COMPACT_SUBMENU_SUBPIXEL_QUERY = "(max-width: 639.98px)";

function subscribeCompactSubmenu(onChange: () => void): () => void {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return () => {};
  const mq1 = window.matchMedia(COMPACT_SUBMENU_QUERY);
  const mq2 = window.matchMedia(COMPACT_SUBMENU_SUBPIXEL_QUERY);
  mq1.addEventListener?.("change", onChange);
  mq2.addEventListener?.("change", onChange);
  return () => {
    mq1.removeEventListener?.("change", onChange);
    mq2.removeEventListener?.("change", onChange);
  };
}

function getCompactSubmenuSnapshot(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return (
    window.matchMedia(COMPACT_SUBMENU_QUERY).matches ||
    window.matchMedia(COMPACT_SUBMENU_SUBPIXEL_QUERY).matches
  );
}

/** 窄屏（compact <640px）二级菜单改内联折叠，避免水平右侧弹出在手机视口被裁切（OCV5-1565）。 */
function useCompactSubmenu(): boolean {
  return useSyncExternalStore(subscribeCompactSubmenu, getCompactSubmenuSnapshot, () => false);
}

type InlineSubContextValue = {
  open: boolean;
  setOpen: (next: boolean) => void;
  triggerId: string;
  contentId: string;
};

const DropdownMenuSubInlineContext = createContext<InlineSubContextValue | null>(null);

function assignRef<T>(ref: ForwardedRef<T> | undefined, value: T | null) {
  if (!ref) return;
  if (typeof ref === "function") ref(value);
  else ref.current = value;
}

export const DropdownMenuContent = forwardRef<
  ComponentRef<typeof RD.Content>,
  ComponentPropsWithoutRef<typeof RD.Content>
>(
  (
    {
      className,
      sideOffset = 6,
      collisionPadding = 8,
      onPointerDownOutside,
      onFocusOutside,
      onInteractOutside,
      onCloseAutoFocus,
      ...props
    },
    ref,
  ) => {
    const contentElRef = useRef<ComponentRef<typeof RD.Content> | null>(null);
    const mergedRef = useCallback(
      (node: ComponentRef<typeof RD.Content> | null) => {
        contentElRef.current = node;
        assignRef(ref, node);
      },
      [ref],
    );

    return (
      <RD.Portal>
        <RD.Content
          ref={mergedRef}
          sideOffset={sideOffset}
          collisionPadding={collisionPadding}
          onPointerDownOutside={guardSelectPortalOutside(onPointerDownOutside)}
          onFocusOutside={guardSelectPortalOutside(onFocusOutside)}
          onInteractOutside={guardSelectPortalOutside(onInteractOutside)}
          onCloseAutoFocus={(event) => {
            onCloseAutoFocus?.(event);
            if (event.defaultPrevented) return;
            // 若在 120ms 退场动画结束前焦点已主动移向菜单外的其它可交互元素（如紧接着
            // 点开另一个菜单或点击输入框），禁止迟到的 FocusScope 把焦点抢回旧触发器并触发
            // 新菜单的 focusOutside 误关。焦点仍在菜单内或落回 body 时仍正常恢复给触发器。
            // 注意：React 卸载时 ref(null) 早于 FocusScope cleanup，优先取 event.target（即
            // 派发 unmountEvent 的菜单容器本身）以免把菜单内元素误判为外部元素。
            const active = typeof document !== "undefined" ? document.activeElement : null;
            const content =
              (event.target instanceof Node ? event.target : null) ?? contentElRef.current;
            if (
              active &&
              active !== document.body &&
              active !== document.documentElement &&
              !content?.contains(active)
            ) {
              event.preventDefault();
            }
          }}
          className={cn(
            // 矮视口（如手机横屏）下按 min(80dvh, Radix 可用高) 封顶并开启纵向滚动（OCV5-778 / OCV5-820）；
            // oc-dropdown-max-h 提供老 WebView 的 80vh 回退，调用方传自定义 max-h-* 时自动让位不冲突。
            !hasUnprefixedMaxH(className) && "oc-dropdown-max-h",
            "oc-surface-popover z-[var(--z-popover-portal)] min-w-[11.5rem] max-w-[calc(100vw-2rem)] overflow-y-auto overflow-x-hidden overscroll-contain rounded-xl p-1.5 text-fg outline-none",
            DEFAULT_DROPDOWN_MAX_H,
            "origin-[var(--radix-popper-transform-origin)] data-[state=open]:animate-pop data-[state=closed]:oc-pop-out",
            className,
          )}
          {...props}
        />
      </RD.Portal>
    );
  },
);
DropdownMenuContent.displayName = "DropdownMenuContent";

export const DropdownMenuItem = forwardRef<
  ComponentRef<typeof RD.Item>,
  ComponentPropsWithoutRef<typeof RD.Item> & { destructive?: boolean }
>(({ className, destructive, ...props }, ref) => (
  <RD.Item
    ref={ref}
    className={cn(
      // 触屏命中高 44px(a11y 走查 shell#9:菜单项 py-2 只有 36px);桌面端(hover 可用)零变化,与 IconButton / Chip 同一约定。
      "flex cursor-pointer select-none items-center gap-2.5 rounded-lg px-2.5 py-2 text-body font-medium outline-none transition-[background-color,color] duration-150 ease-standard data-[disabled]:pointer-events-none data-[disabled]:opacity-50 data-[highlighted]:bg-hover [@media(hover:none)]:min-h-11 [&_svg]:shrink-0 [&_svg]:opacity-75 data-[highlighted]:[&_svg]:opacity-100",
      destructive && "text-danger data-[highlighted]:bg-danger-soft",
      className,
    )}
    {...props}
  />
));
DropdownMenuItem.displayName = "DropdownMenuItem";

export function DropdownMenuLabel({ className, ...props }: ComponentPropsWithoutRef<typeof RD.Label>) {
  return (
    <RD.Label
      className={cn("px-2.5 py-1.5 text-caption font-semibold uppercase tracking-wider text-faint", className)}
      {...props}
    />
  );
}

export function DropdownMenuSeparator({ className, ...props }: ComponentPropsWithoutRef<typeof RD.Separator>) {
  return <RD.Separator className={cn("-mx-0.5 my-1.5 h-px bg-border/80", className)} {...props} />;
}

export function DropdownMenuSub({
  open,
  defaultOpen = false,
  onOpenChange,
  children,
}: ComponentPropsWithoutRef<typeof RD.Sub>) {
  const compact = useCompactSubmenu();
  const [uncontrolledOpen, setUncontrolledOpen] = useState(defaultOpen);
  const triggerId = useId();
  const contentId = useId();

  const isControlled = open !== undefined;
  const currentOpen = isControlled ? open : uncontrolledOpen;
  const setOpen = useCallback(
    (next: boolean) => {
      if (!isControlled) setUncontrolledOpen(next);
      onOpenChange?.(next);
    },
    [isControlled, onOpenChange],
  );

  const inlineValue = useMemo<InlineSubContextValue | null>(
    () => (compact ? { open: currentOpen, setOpen, triggerId, contentId } : null),
    [compact, currentOpen, setOpen, triggerId, contentId],
  );

  if (compact) {
    return (
      <DropdownMenuSubInlineContext.Provider value={inlineValue}>
        {children}
      </DropdownMenuSubInlineContext.Provider>
    );
  }

  return (
    <RD.Sub open={open} defaultOpen={defaultOpen} onOpenChange={onOpenChange}>
      {children}
    </RD.Sub>
  );
}

export const DropdownMenuSubTrigger = forwardRef<
  ComponentRef<typeof RD.SubTrigger>,
  ComponentPropsWithoutRef<typeof RD.SubTrigger>
>(({ className, children, id, onKeyDown, onSelect: _domOnSelect, ...props }, ref) => {
  const inlineSub = useContext(DropdownMenuSubInlineContext);

  if (inlineSub) {
    return (
      <RD.Item
        ref={ref}
        id={id ?? inlineSub.triggerId}
        aria-expanded={inlineSub.open}
        aria-controls={inlineSub.open ? inlineSub.contentId : undefined}
        data-state={inlineSub.open ? "open" : "closed"}
        data-submenu-inline-trigger="true"
        onKeyDown={(event) => {
          onKeyDown?.(event);
          if (event.defaultPrevented) return;
          if (event.key === "ArrowRight" && !inlineSub.open) {
            event.preventDefault();
            inlineSub.setOpen(true);
          } else if (event.key === "ArrowLeft" && inlineSub.open) {
            event.preventDefault();
            inlineSub.setOpen(false);
          }
        }}
        className={cn(
          "flex cursor-pointer select-none items-center gap-2.5 rounded-lg px-2.5 py-2 text-body font-medium outline-none transition-[background-color,color] duration-150 ease-standard data-[disabled]:pointer-events-none data-[disabled]:opacity-50 data-[highlighted]:bg-hover data-[state=open]:bg-hover [@media(hover:none)]:min-h-11 [&_svg]:shrink-0 [&_svg]:opacity-75 data-[highlighted]:[&_svg]:opacity-100",
          className,
        )}
        {...props}
        onSelect={(event) => {
          event.preventDefault();
          inlineSub.setOpen(!inlineSub.open);
        }}
      >
        {children}
        <ChevronRight
          size={14}
          aria-hidden
          className={cn(
            "ml-auto shrink-0 text-faint transition-transform duration-150",
            inlineSub.open && "rotate-90",
          )}
        />
      </RD.Item>
    );
  }

  return (
    <RD.SubTrigger
      ref={ref}
      id={id}
      onKeyDown={onKeyDown}
      onSelect={_domOnSelect}
      className={cn(
        "flex cursor-pointer select-none items-center gap-2.5 rounded-lg px-2.5 py-2 text-body font-medium outline-none transition-[background-color,color] duration-150 ease-standard data-[disabled]:pointer-events-none data-[disabled]:opacity-50 data-[highlighted]:bg-hover data-[state=open]:bg-hover [@media(hover:none)]:min-h-11 [&_svg]:shrink-0 [&_svg]:opacity-75 data-[highlighted]:[&_svg]:opacity-100",
        className,
      )}
      {...props}
    >
      {children}
      <ChevronRight size={14} className="ml-auto shrink-0 text-faint" />
    </RD.SubTrigger>
  );
});
DropdownMenuSubTrigger.displayName = "DropdownMenuSubTrigger";

export const DropdownMenuSubContent = forwardRef<
  ComponentRef<typeof RD.SubContent>,
  ComponentPropsWithoutRef<typeof RD.SubContent>
>(
  (
    {
      className,
      children,
      id,
      sideOffset = 4,
      alignOffset,
      avoidCollisions,
      collisionBoundary,
      collisionPadding = 8,
      arrowPadding,
      sticky,
      hideWhenDetached,
      loop,
      forceMount,
      onEscapeKeyDown,
      onPointerDownOutside,
      onFocusOutside,
      onInteractOutside,
      asChild,
      ...domProps
    },
    ref,
  ) => {
    const inlineSub = useContext(DropdownMenuSubInlineContext);

    if (inlineSub) {
      if (!inlineSub.open && !forceMount) return null;
      return (
        <RD.Group
          ref={ref}
          id={id ?? inlineSub.contentId}
          aria-labelledby={inlineSub.triggerId}
          data-state={inlineSub.open ? "open" : "closed"}
          data-submenu-inline="true"
          hidden={!inlineSub.open}
          className="my-1 ml-3 flex flex-col gap-0.5 border-l border-border/70 pl-2"
          {...domProps}
        >
          {children}
        </RD.Group>
      );
    }

    return (
      <RD.Portal>
        <RD.SubContent
          ref={ref}
          id={id}
          sideOffset={sideOffset}
          alignOffset={alignOffset}
          avoidCollisions={avoidCollisions}
          collisionBoundary={collisionBoundary}
          collisionPadding={collisionPadding}
          arrowPadding={arrowPadding}
          sticky={sticky}
          hideWhenDetached={hideWhenDetached}
          loop={loop}
          forceMount={forceMount}
          asChild={asChild}
          onEscapeKeyDown={onEscapeKeyDown}
          onPointerDownOutside={guardSelectPortalOutside(onPointerDownOutside)}
          onFocusOutside={guardSelectPortalOutside(onFocusOutside)}
          onInteractOutside={guardSelectPortalOutside(onInteractOutside)}
          className={cn(
            !hasUnprefixedMaxH(className) && "oc-dropdown-max-h",
            "oc-surface-popover z-[var(--z-popover-portal)] min-w-[11.5rem] max-w-[calc(100vw-2rem)] overflow-y-auto overflow-x-hidden overscroll-contain rounded-xl p-1.5 text-fg outline-none",
            DEFAULT_DROPDOWN_MAX_H,
            "origin-[var(--radix-popper-transform-origin)] data-[state=open]:animate-pop data-[state=closed]:oc-pop-out",
            className,
          )}
          {...domProps}
        >
          {children}
        </RD.SubContent>
      </RD.Portal>
    );
  },
);
DropdownMenuSubContent.displayName = "DropdownMenuSubContent";
