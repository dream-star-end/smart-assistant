import { ChevronDown, FolderOpen, Puzzle, Sparkles, Users } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { PRODUCT_CAPABILITIES } from "../../lib/productCapabilities";
import { cn } from "../../lib/utils";
import { AtelierIcon } from "../ui/AtelierIcons";

export const SIDEBAR_WORKSPACE_COLLAPSED_STORAGE_KEY = "oc_v5_sidebar_workspace_collapsed_v1";
export const SIDEBAR_MOBILE_WORKSPACE_COLLAPSED_STORAGE_KEY =
  "oc_v5_sidebar_workspace_collapsed_mobile_v1";

type WorkspaceItemId = "library" | "tasks" | "sites" | "experts" | "skills" | "plugins";

type WorkspaceLauncherItem = {
  id: WorkspaceItemId;
  testId: string;
  fullName: string;
  activeAria: "true" | "page";
  productFeature?: string;
  productControl?: boolean;
  onClick: () => void;
  active: boolean;
};

export type WorkspaceLauncherProps = {
  isMobile: boolean;
  onOpenLibrary?: () => void;
  isLibraryActive?: boolean;
  onOpenBoard?: () => void;
  boardActive?: boolean;
  onOpenSites?: () => void;
  sitesActive?: boolean;
  onOpenExperts?: () => void;
  isExpertsActive?: boolean;
  onOpenSkills?: () => void;
  isSkillsActive?: boolean;
  onOpenPlugins?: () => void;
  isPluginsActive?: boolean;
  onCollapsedChange?: (collapsed: boolean) => void;
};

function workspaceCollapsedStorageKey(isMobile: boolean): string {
  return isMobile
    ? SIDEBAR_MOBILE_WORKSPACE_COLLAPSED_STORAGE_KEY
    : SIDEBAR_WORKSPACE_COLLAPSED_STORAGE_KEY;
}

export function readWorkspaceCollapsed(isMobile: boolean): boolean {
  try {
    return localStorage.getItem(workspaceCollapsedStorageKey(isMobile)) === "1";
  } catch {
    return false;
  }
}

export function writeWorkspaceCollapsed(isMobile: boolean, collapsed: boolean): void {
  try {
    localStorage.setItem(workspaceCollapsedStorageKey(isMobile), collapsed ? "1" : "0");
  } catch {
    /* private mode / quota */
  }
}

function renderWorkspaceIcon(id: WorkspaceItemId, size: number): ReactNode {
  switch (id) {
    case "library":
      return <FolderOpen size={size} strokeWidth={1.65} aria-hidden />;
    case "tasks":
      return <AtelierIcon name="tasks" size={size} />;
    case "sites":
      return <AtelierIcon name="sites" size={size} />;
    case "experts":
      return <Users size={size} strokeWidth={1.65} aria-hidden />;
    case "skills":
      return <Sparkles size={size} strokeWidth={1.65} aria-hidden />;
    case "plugins":
      return <Puzzle size={size} strokeWidth={1.65} aria-hidden />;
  }
}

/**
 * 侧栏「工作台」入口区：
 * 与整栏单色克制语义完全统一（线性图标 + 透明扁平底 + hover/active 柔和层次），
 * 采用紧凑 2 列网格兼顾单步直达与纵向空间效率，支持点击标题按需收起。
 */
export function WorkspaceLauncher({
  isMobile,
  onOpenLibrary,
  isLibraryActive,
  onOpenBoard,
  boardActive,
  onOpenSites,
  sitesActive,
  onOpenExperts,
  isExpertsActive,
  onOpenSkills,
  isSkillsActive,
  onOpenPlugins,
  isPluginsActive,
  onCollapsedChange,
}: WorkspaceLauncherProps) {
  const [prevIsMobile, setPrevIsMobile] = useState(isMobile);
  const [collapsed, setCollapsed] = useState<boolean>(() => readWorkspaceCollapsed(isMobile));

  if (prevIsMobile !== isMobile) {
    setPrevIsMobile(isMobile);
    const nextCollapsed = readWorkspaceCollapsed(isMobile);
    if (nextCollapsed !== collapsed) {
      setCollapsed(nextCollapsed);
    }
  }

  const lastReportedRef = useRef<boolean>(collapsed);
  useEffect(() => {
    if (lastReportedRef.current !== collapsed) {
      lastReportedRef.current = collapsed;
      onCollapsedChange?.(collapsed);
    }
  }, [collapsed, onCollapsedChange]);

  const items: WorkspaceLauncherItem[] = [];
  if (onOpenLibrary) {
    items.push({
      id: "library",
      testId: "library-nav",
      fullName: "资料库",
      productControl: true,
      activeAria: "true",
      onClick: onOpenLibrary,
      active: Boolean(isLibraryActive),
    });
  }
  if (onOpenBoard) {
    items.push({
      id: "tasks",
      testId: "taskboard-nav",
      fullName: "我的任务",
      productFeature: PRODUCT_CAPABILITIES.taskboard.id,
      activeAria: "true",
      onClick: onOpenBoard,
      active: Boolean(boardActive),
    });
  }
  if (onOpenSites) {
    items.push({
      id: "sites",
      testId: "sites-nav",
      fullName: "网站",
      productControl: true,
      activeAria: "true",
      onClick: onOpenSites,
      active: Boolean(sitesActive),
    });
  }
  if (onOpenExperts) {
    items.push({
      id: "experts",
      testId: "experts-nav",
      fullName: "专家",
      productFeature: PRODUCT_CAPABILITIES.agents.id,
      activeAria: "page",
      onClick: onOpenExperts,
      active: Boolean(isExpertsActive),
    });
  }
  if (onOpenSkills) {
    items.push({
      id: "skills",
      testId: "skills-nav",
      fullName: "技能",
      productFeature: PRODUCT_CAPABILITIES.skills.id,
      activeAria: "page",
      onClick: onOpenSkills,
      active: Boolean(isSkillsActive),
    });
  }
  if (onOpenPlugins) {
    items.push({
      id: "plugins",
      testId: "plugins-nav",
      fullName: "插件",
      productFeature: PRODUCT_CAPABILITIES.connectors.id,
      activeAria: "page",
      onClick: onOpenPlugins,
      active: Boolean(isPluginsActive),
    });
  }

  if (items.length === 0) return null;

  const activeItem = items.find((item) => item.active);

  const handleToggleCollapsed = () => {
    const next = !collapsed;
    setCollapsed(next);
    writeWorkspaceCollapsed(isMobile, next);
    lastReportedRef.current = next;
    onCollapsedChange?.(next);
  };

  return (
    <div
      className="mt-2 flex flex-col gap-0.5"
      data-testid="sidebar-group-workspace"
      data-workspace-collapsed={collapsed ? "true" : "false"}
    >
      <button
        type="button"
        data-product-control
        data-testid="workspace-section-toggle"
        aria-expanded={!collapsed}
        onClick={handleToggleCollapsed}
        className="group/sec flex min-h-6 w-fit items-center gap-1 rounded-md pl-2.5 pr-1.5 text-left text-caption font-medium tracking-wide text-faint outline-none transition-colors hover:text-muted focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-9"
      >
        <span>工作台</span>
        {collapsed && activeItem && (
          <span className="text-micro font-normal text-muted">· {activeItem.fullName}</span>
        )}
        <ChevronDown
          size={11}
          strokeWidth={1.8}
          aria-hidden
          className={cn(
            "shrink-0 opacity-70 transition-transform duration-150",
            collapsed && "-rotate-90",
          )}
        />
      </button>

      {!collapsed && (
        <div className="grid grid-cols-2 gap-x-1 gap-y-0.5">
          {items.map((item, index) => {
            const isOddLast = items.length % 2 === 1 && index === items.length - 1;
            return (
              <button
                key={item.id}
                type="button"
                data-testid={item.testId}
                data-product-feature={item.productFeature}
                data-product-control={item.productControl ? true : undefined}
                data-active={item.active ? "true" : undefined}
                data-span-full={isOddLast ? "true" : undefined}
                aria-label={item.fullName}
                title={item.fullName}
                aria-current={item.active ? item.activeAria : undefined}
                onClick={item.onClick}
                className={cn(
                  "oc-btn-tactile group flex h-8 min-w-0 items-center gap-2 rounded-lg px-2.5 text-left text-body outline-none transition-colors duration-150 ease-standard focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11",
                  isOddLast && "col-span-2",
                  item.active
                    ? "bg-sidebar-active font-medium text-fg shadow-sidebar-active"
                    : "font-normal text-muted hover:bg-hover/75 hover:text-fg",
                )}
              >
                <span
                  className={cn(
                    "flex size-4 shrink-0 items-center justify-center transition-colors duration-150",
                    item.active ? "text-fg" : "text-faint group-hover:text-fg",
                  )}
                  aria-hidden="true"
                >
                  {renderWorkspaceIcon(item.id, 15)}
                </span>
                <span className="truncate">{item.fullName}</span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
