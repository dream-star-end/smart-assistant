import * as RT from "@radix-ui/react-tooltip";
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { cn } from "../../lib/utils";

const HasTooltipProviderContext = createContext(false);

/** 挂在 App 根部一次,内部所有 Tooltip 共享延迟/分组。 */
export function TooltipProvider({ children }: { children: ReactNode }) {
  return (
    <HasTooltipProviderContext.Provider value={true}>
      <RT.Provider delayDuration={300} skipDelayDuration={150}>
        {children}
      </RT.Provider>
    </HasTooltipProviderContext.Provider>
  );
}

export function Tooltip({
  content,
  children,
  side = "top",
  sideOffset = 6,
  touchTap = false,
}: {
  content: ReactNode;
  children: ReactNode;
  side?: "top" | "right" | "bottom" | "left";
  sideOffset?: number;
  /**
   * 触屏设备友好模式：用于信息图标、徽标、截断文字等非导航触发器，
   * 点击/轻触时切换展示提示内容并在外部点击或 3.5s 后自动收起。
   */
  touchTap?: boolean;
}) {
  const hasProvider = useContext(HasTooltipProviderContext);
  const [touchOpen, setTouchOpen] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  if (!content) return <>{children}</>;

  const handleOpenChange = (next: boolean) => {
    setTouchOpen(next);
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  };

  const body = (
    <RT.Root
      open={touchTap ? touchOpen : undefined}
      onOpenChange={touchTap ? handleOpenChange : undefined}
    >
      <RT.Trigger
        asChild
        onClick={
          touchTap
            ? (e) => {
                // 仅在触屏 / 无 hover 环境或显式启用 touchTap 时支持点击切换
                e.stopPropagation();
                setTouchOpen((prev) => {
                  const next = !prev;
                  if (timerRef.current !== null) window.clearTimeout(timerRef.current);
                  if (next) {
                    timerRef.current = window.setTimeout(() => setTouchOpen(false), 3500);
                  }
                  return next;
                });
              }
            : undefined
        }
      >
        {children}
      </RT.Trigger>
      <RT.Portal>
        <RT.Content
          side={side}
          sideOffset={sideOffset}
          onPointerDownOutside={touchTap ? () => handleOpenChange(false) : undefined}
          className={cn(
            "oc-tooltip-card z-[var(--z-tooltip)] max-w-xs select-none rounded-md px-2.5 py-1.5 text-meta font-medium leading-snug",
            "data-[state=delayed-open]:animate-pop data-[state=instant-open]:animate-pop data-[state=closed]:oc-pop-out",
          )}
        >
          {content}
          <RT.Arrow className="oc-tooltip-arrow" />
        </RT.Content>
      </RT.Portal>
    </RT.Root>
  );
  return hasProvider ? body : <TooltipProvider>{body}</TooltipProvider>;
}
