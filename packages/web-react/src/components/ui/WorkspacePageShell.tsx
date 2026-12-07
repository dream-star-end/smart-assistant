import { ArrowLeft } from "lucide-react";
import { type ReactNode, createContext, isValidElement, useContext } from "react";
import { cn } from "../../lib/utils";
import { WorkspaceShellHeader } from "./WorkspaceShellHeader";

export type WorkspaceBackToChatContextValue = {
  onBackToChat: () => void;
  hasActiveSession?: boolean;
} | null;

/**
 * 6 大工作台统一「返回对话」出口上下文（A-P1-3）：
 * 由 AppSecondaryRoutes 统一注入，WorkspacePageShell 在侧栏折叠、移动端或存在活跃会话时
 * 于顶栏左侧呈现克制的「← 返回对话」按钮；若页面自身已渲染返回按钮（如 LibraryWorkspaceView
 * 或详情子页的返回列表按钮）则自动跳过，避免重复渲染。
 */
export const WorkspaceBackToChatContext = createContext<WorkspaceBackToChatContextValue>(null);

function hasEmbeddedBackControl(node: ReactNode, depth = 0): boolean {
  if (
    depth > 5 ||
    node == null ||
    typeof node === "boolean" ||
    typeof node === "string" ||
    typeof node === "number"
  ) {
    return false;
  }
  if (Array.isArray(node)) {
    return node.some((child) => hasEmbeddedBackControl(child, depth + 1));
  }
  if (!isValidElement(node)) return false;
  if (node.type === ArrowLeft) return true;
  const props = node.props as Record<string, unknown> | undefined;
  if (!props) return false;
  const ariaLabel = typeof props["aria-label"] === "string" ? props["aria-label"] : "";
  const title = typeof props.title === "string" ? props.title : "";
  const testId = typeof props["data-testid"] === "string" ? props["data-testid"] : "";
  if (
    ariaLabel.includes("返回") ||
    title.includes("返回") ||
    testId.endsWith("-back") ||
    testId === "workspace-back-to-chat" ||
    typeof props.onBackToChat === "function"
  ) {
    return true;
  }
  if ("children" in props && props.children != null) {
    return hasEmbeddedBackControl(props.children as ReactNode, depth + 1);
  }
  return false;
}

export type WorkspaceCanvasWidth = "wide" | "reading" | "narrow" | "full";

const CANVAS_WIDTH_CLASS: Record<Exclude<WorkspaceCanvasWidth, "full">, string> = {
  wide: "mx-auto flex min-w-0 w-full max-w-[1080px] flex-col gap-5 px-4 py-5 sm:px-6 sm:py-6",
  reading: "mx-auto flex min-w-0 w-full max-w-[960px] flex-col gap-5 px-4 py-5 sm:px-6 sm:py-6",
  narrow: "mx-auto flex min-w-0 w-full max-w-3xl flex-col gap-5 px-4 py-5 sm:px-6 sm:py-6",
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
  /** 可选：显式「返回对话」回调（优先于 WorkspaceBackToChatContext）。 */
  onBackToChat?: () => void;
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
  onBackToChat,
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
  const backCtx = useContext(WorkspaceBackToChatContext);
  const effectiveBackToChat = onBackToChat ?? backCtx?.onBackToChat;
  const pageAlreadyHasBackControl =
    hasEmbeddedBackControl(title) || hasEmbeddedBackControl(headerLeft);
  const showBackToChat = Boolean(effectiveBackToChat) && !pageAlreadyHasBackControl;
  const showBackOnDesktop = Boolean(onBackToChat || sidebarCollapsed || backCtx?.hasActiveSession);

  return (
    <div
      data-testid={testId}
      data-product-feature={productFeature}
      className={cn("flex min-h-0 min-w-0 flex-1 flex-col bg-bg", className)}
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
        {showBackToChat && effectiveBackToChat && (
          <button
            type="button"
            data-product-control
            data-testid="workspace-back-to-chat"
            onClick={effectiveBackToChat}
            aria-label="返回对话"
            title="返回对话"
            className={cn(
              "oc-btn-tactile inline-flex h-8 shrink-0 items-center justify-center gap-1 rounded-lg px-2 text-meta font-medium text-muted outline-none transition-colors hover:bg-hover hover:text-fg focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-10 [@media(hover:none)]:min-w-10",
              !showBackOnDesktop && "md:hidden",
            )}
          >
            <ArrowLeft size={15} strokeWidth={1.75} aria-hidden="true" />
            <span className="hidden sm:inline">返回对话</span>
          </button>
        )}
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
          <div className={cn("min-h-0 flex-1 overflow-y-auto overflow-x-hidden", scrollClassName)}>
            <div className={cn("flex min-h-full min-w-0 flex-col", contentClassName)}>{children}</div>
          </div>
        ) : (
          <div className={cn("flex min-h-0 min-w-0 flex-1 flex-col", contentClassName)}>{children}</div>
        )
      ) : scrollable ? (
        <div className={cn("min-h-0 flex-1 overflow-y-auto overflow-x-hidden", scrollClassName)}>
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
