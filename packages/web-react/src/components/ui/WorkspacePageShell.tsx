import type { ReactNode } from "react";
import { cn } from "../../lib/utils";
import { WorkspaceShellHeader } from "./WorkspaceShellHeader";

export type WorkspaceCanvasWidth = "wide" | "reading" | "narrow" | "full";

const CANVAS_WIDTH_CLASS: Record<Exclude<WorkspaceCanvasWidth, "full">, string> = {
  wide: "mx-auto flex w-full max-w-[1080px] flex-col gap-5 px-4 py-5 sm:px-6 sm:py-6",
  reading: "mx-auto flex w-full max-w-[960px] flex-col gap-5 px-4 py-5 sm:px-6 sm:py-6",
  narrow: "mx-auto flex w-full max-w-3xl flex-col gap-5 px-4 py-5 sm:px-6 sm:py-6",
};

export interface WorkspacePageShellProps {
  /** 顶栏左侧标准页面标题（若左侧需放顶栏底线 Tabs 等自定义内容，可改传 headerLeft）。 */
  title?: ReactNode;
  /** 紧邻标题右侧的轻量计数徽标。 */
  count?: ReactNode;
  /** 顶栏左侧自定义区域（与 title 同时传入时排在标题之后）。 */
  headerLeft?: ReactNode;
  /** 顶栏右侧动作区（搜索框、筛选、主操作按钮、更多菜单、帮助等）。 */
  headerRight?: ReactNode;
  /** 紧贴顶栏下方的二级通栏（如任务面板底线页签条、或移动端搜索条）。 */
  subHeader?: ReactNode;
  onOpenMobileNav?: () => void;
  mobileNavLabel?: string;
  mobileLeftExtra?: ReactNode;
  sidebarCollapsed?: boolean;
  onExpandSidebar?: () => void;
  sessionUnreadCount?: number;
  collapsedExtra?: ReactNode;
  /** 画布内容区最大宽度档位：wide(1080px, 默认) / reading(960px) / narrow(768px) / full(全宽)。 */
  maxWidth?: WorkspaceCanvasWidth;
  /** 是否内置纵向滚动容器；看板等自管理列滚动的视图传 false。 */
  scrollable?: boolean;
  headerBorder?: "subtle" | "none";
  headerClassName?: string;
  headerContentClassName?: string;
  className?: string;
  scrollClassName?: string;
  contentClassName?: string;
  "data-testid"?: string;
  "data-product-feature"?: string;
  "data-product-entry-scope"?: string;
  children: ReactNode;
}

/**
 * 全站独立工作区页面统一壳层（资料库 / 网站 / 能力市场 / 插件与技能 / 自动化 / 记忆 / 任务面板 / 项目主页）：
 * - 桌面端与移动端一律常驻 52px WorkspaceShellHeader，彻底消除切页时顶栏消失与标题下沉跳动；
 * - 统一画布背景、最大宽度档位与响应式内边距，不再各页手写一套壳层与间距。
 */
export function WorkspacePageShell({
  title,
  count,
  headerLeft,
  headerRight,
  subHeader,
  onOpenMobileNav,
  mobileNavLabel,
  mobileLeftExtra,
  sidebarCollapsed,
  onExpandSidebar,
  sessionUnreadCount,
  collapsedExtra,
  maxWidth = "wide",
  scrollable = true,
  headerBorder = "subtle",
  headerClassName,
  headerContentClassName,
  className,
  scrollClassName,
  contentClassName,
  "data-testid": testId,
  "data-product-feature": productFeature,
  "data-product-entry-scope": productEntryScope,
  children,
}: WorkspacePageShellProps) {
  return (
    <div
      data-testid={testId}
      data-product-feature={productFeature}
      className={cn("flex min-h-0 flex-1 flex-col bg-bg", className)}
    >
      <WorkspaceShellHeader
        onOpenMobileNav={onOpenMobileNav}
        mobileNavLabel={mobileNavLabel}
        mobileLeftExtra={mobileLeftExtra}
        sidebarCollapsed={sidebarCollapsed}
        onExpandSidebar={onExpandSidebar}
        sessionUnreadCount={sessionUnreadCount}
        collapsedExtra={collapsedExtra}
        border={headerBorder}
        className={headerClassName}
        contentClassName={cn("gap-x-3", headerContentClassName)}
        data-product-entry-scope={productEntryScope}
      >
        {(title != null || count != null) && (
          <div className="flex min-w-0 items-center gap-2">
            {typeof title === "string" ? (
              <h1 className="truncate text-title font-semibold tracking-tight text-fg">{title}</h1>
            ) : (
              title
            )}
            {count}
          </div>
        )}
        {headerLeft}
        {headerRight && (
          <div className="ml-auto flex min-w-0 shrink-0 items-center gap-1.5 sm:gap-2">
            {headerRight}
          </div>
        )}
      </WorkspaceShellHeader>

      {subHeader}

      {maxWidth === "full" ? (
        scrollable ? (
          <div className={cn("min-h-0 flex-1 overflow-y-auto", scrollClassName)}>
            <div className={cn("flex min-h-full flex-col", contentClassName)}>{children}</div>
          </div>
        ) : (
          <div className={cn("flex min-h-0 flex-1 flex-col", contentClassName)}>{children}</div>
        )
      ) : scrollable ? (
        <div className={cn("min-h-0 flex-1 overflow-y-auto", scrollClassName)}>
          <div className={cn(CANVAS_WIDTH_CLASS[maxWidth], contentClassName)}>{children}</div>
        </div>
      ) : (
        <div className={cn("min-h-0 flex-1", CANVAS_WIDTH_CLASS[maxWidth], contentClassName)}>
          {children}
        </div>
      )}
    </div>
  );
}
