import { ChevronDown, Network } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { PRODUCT_CAPABILITIES } from "../../lib/productCapabilities";
import { cn } from "../../lib/utils";
import { badgeVariants } from "../ui/Badge";
import { SidebarSolarIcon } from "./SidebarSolarIcons";

export const SIDEBAR_WORKSPACE_COLLAPSED_STORAGE_KEY = "oc_v5_sidebar_more_tools_collapsed_v2";
export const SIDEBAR_MOBILE_WORKSPACE_COLLAPSED_STORAGE_KEY =
  "oc_v5_sidebar_more_tools_collapsed_mobile_v2";

type WorkspaceItemId = "library" | "tasks" | "cluster" | "automations" | "studio" | "plugins" | "skills" | "sites" | "experts";

export type WorkspaceBadgeTone = "accent" | "warning" | "danger";

export type WorkspaceLauncherItem = {
  id: WorkspaceItemId;
  testId: string;
  fullName: string;
  activeAria: "page";
  featureId?: string;
  productControl?: boolean;
  onClick: () => void;
  active: boolean;
  badgeCount?: number;
  badgeTone?: WorkspaceBadgeTone;
};

export type WorkspaceLauncherProps = {
  isMobile: boolean;
  onOpenLibrary?: () => void;
  isLibraryActive?: boolean;
  onOpenBoard?: () => void;
  boardActive?: boolean;
  onOpenCluster?: () => void;
  isClusterActive?: boolean;
  onOpenAutomations?: () => void;
  isAutomationsActive?: boolean;
  tasksBadgeCount?: number;
  tasksBadgeTone?: WorkspaceBadgeTone;
  onOpenStudio?: () => void;
  isStudioActive?: boolean;
  onOpenSites?: () => void;
  sitesActive?: boolean;
  onOpenExperts?: () => void;
  isExpertsActive?: boolean;
  onOpenSkills?: () => void;
  isSkillsActive?: boolean;
  onOpenPlugins?: () => void;
  isPluginsActive?: boolean;
  pluginsBadgeCount?: number;
  pluginsBadgeTone?: WorkspaceBadgeTone;
  isPluginsSkillsActive?: boolean;
  onCollapsedChange?: (collapsed: boolean) => void;
};

function workspaceCollapsedStorageKey(isMobile: boolean): string {
  return isMobile
    ? SIDEBAR_MOBILE_WORKSPACE_COLLAPSED_STORAGE_KEY
    : SIDEBAR_WORKSPACE_COLLAPSED_STORAGE_KEY;
}

/**
 * 低频入口轻分组默认折叠（方案 C & A-P1-5）：
 * 首次访问（raw === null，含移动端）及非 "0" 值一律默认折叠，避免挤占首屏会话列表；
 * 仅当用户显式展开并写入 "0" 时保持展开。
 */
export function readWorkspaceCollapsed(isMobile: boolean): boolean {
  try {
    const raw = localStorage.getItem(workspaceCollapsedStorageKey(isMobile));
    if (raw === null) return true;
    return raw !== "0";
  } catch {
    return true;
  }
}

export function writeWorkspaceCollapsed(isMobile: boolean, collapsed: boolean): void {
  try {
    localStorage.setItem(workspaceCollapsedStorageKey(isMobile), collapsed ? "1" : "0");
  } catch {
    /* private mode / quota */
  }
}

function renderWorkspaceIcon(id: WorkspaceItemId, size: number, active: boolean): ReactNode {
  if (id === "cluster") {
    return (
      <Network
        size={16}
        strokeWidth={1.75}
        className={cn(
          "shrink-0 transition-colors",
          active ? "text-accent" : "text-muted group-hover:text-fg",
        )}
      />
    );
  }
  return <SidebarSolarIcon name={id} size={size} />;
}

function badgePillClass(tone: WorkspaceBadgeTone): string {
  return badgeVariants({ tone, size: "sm" });
}

function badgeDotClass(tone: WorkspaceBadgeTone): string {
  if (tone === "danger") return "bg-danger";
  if (tone === "warning") return "bg-warning";
  return "bg-accent";
}

function WorkspaceNavRow({ item: it }: { item: WorkspaceLauncherItem }) {
  const badgeCount =
    typeof it.badgeCount === "number" && Number.isFinite(it.badgeCount) && it.badgeCount > 0
      ? Math.floor(it.badgeCount)
      : 0;
  const badgeTone: WorkspaceBadgeTone = it.badgeTone ?? "accent";
  const labelWithBadge =
    badgeCount > 0 ? `${it.fullName}（${badgeCount} 项待处理）` : it.fullName;

  return (
    <button
      type="button"
      data-testid={it.testId}
      data-product-feature={it.featureId}
      data-product-control={it.productControl ? true : undefined}
      data-active={it.active ? "true" : undefined}
      aria-label={labelWithBadge}
      title={labelWithBadge}
      aria-current={it.active ? it.activeAria : undefined}
      onClick={it.onClick}
      className={cn(
        "oc-mobile-target oc-btn-tactile group flex h-9 w-full min-w-0 items-center gap-2.5 rounded-lg px-2.5 text-left text-section outline-none transition-colors duration-150 ease-standard focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11",
        it.active
          ? "bg-sidebar-active font-medium text-fg shadow-sidebar-active"
          : "font-normal text-muted hover:bg-hover/75 hover:text-fg",
      )}
    >
      <span
        className="flex size-[18px] shrink-0 items-center justify-center"
        aria-hidden="true"
      >
        {renderWorkspaceIcon(it.id, 18, it.active)}
      </span>
      <span className="min-w-0 flex-1 truncate">{it.fullName}</span>
      {badgeCount > 0 && (
        <span
          data-testid={`${it.id}-nav-badge`}
          data-badge-tone={badgeTone}
          aria-hidden="true"
          className={cn(
            "ml-auto inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full px-1 text-micro font-semibold tabular-nums leading-none",
            badgePillClass(badgeTone),
          )}
        >
          {badgeCount > 99 ? "99+" : badgeCount}
        </span>
      )}
    </button>
  );
}

/**
 * 侧栏 Manus 极简单列导航区（方案 C）：
 * - 高频入口「资料库」「我的任务」直接与「新建会话」无缝衔接为单列无框行；
 * - 低频入口「插件」「技能」「网站」「专家」收进默认折叠的「更多工具」轻分组，
 *   收起态保留当前页提示与 6px 聚合状态点，最大化释放下方「最近 / 项目」会话列表空间。
 */
export function WorkspaceLauncher({
  isMobile,
  onOpenLibrary,
  isLibraryActive,
  onOpenBoard,
  boardActive,
  onOpenCluster,
  isClusterActive,
  onOpenAutomations,
  isAutomationsActive,
  tasksBadgeCount,
  tasksBadgeTone = "warning",
  onOpenStudio,
  isStudioActive,
  onOpenSites,
  sitesActive,
  onOpenExperts,
  isExpertsActive,
  onOpenSkills,
  isSkillsActive,
  onOpenPlugins,
  isPluginsActive,
  pluginsBadgeCount,
  pluginsBadgeTone = "warning",
  isPluginsSkillsActive,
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

  const primaryItems: WorkspaceLauncherItem[] = [];
  if (onOpenLibrary) {
    primaryItems.push({
      id: "library",
      testId: "library-nav",
      fullName: "资料库",
      productControl: true,
      activeAria: "page",
      onClick: onOpenLibrary,
      active: Boolean(isLibraryActive),
    });
  }
  if (onOpenBoard) {
    primaryItems.push({
      id: "tasks",
      testId: "taskboard-nav",
      fullName: "我的任务",
      featureId: PRODUCT_CAPABILITIES.taskboard.id,
      activeAria: "page",
      onClick: onOpenBoard,
      active: Boolean(boardActive),
      badgeCount: tasksBadgeCount,
      badgeTone: tasksBadgeTone,
    });
  }

  const secondaryItems: WorkspaceLauncherItem[] = [];
  if (onOpenCluster) {
    secondaryItems.push({
      id: "cluster",
      testId: "cluster-nav",
      fullName: "常驻集群",
      productControl: true,
      activeAria: "page",
      onClick: onOpenCluster,
      active: Boolean(isClusterActive),
    });
  }
  if (onOpenAutomations) {
    secondaryItems.push({
      id: "automations",
      testId: "automations-nav",
      fullName: "自动化",
      productControl: true,
      activeAria: "page",
      onClick: onOpenAutomations,
      active: Boolean(isAutomationsActive),
    });
  }
  if (onOpenStudio) {
    secondaryItems.push({
      id: "studio",
      testId: "studio-nav",
      fullName: "媒体工坊",
      productControl: true,
      activeAria: "page",
      onClick: onOpenStudio,
      active: Boolean(isStudioActive),
    });
  }
  if (onOpenPlugins) {
    secondaryItems.push({
      id: "plugins",
      testId: "plugins-nav",
      fullName: "插件",
      featureId: PRODUCT_CAPABILITIES.connectors.id,
      activeAria: "page",
      onClick: onOpenPlugins,
      active: Boolean(isPluginsActive ?? (!isSkillsActive && isPluginsSkillsActive)),
      badgeCount: pluginsBadgeCount,
      badgeTone: pluginsBadgeTone,
    });
  }
  if (onOpenSkills) {
    secondaryItems.push({
      id: "skills",
      testId: "skills-nav",
      fullName: "技能",
      featureId: PRODUCT_CAPABILITIES.skills.id,
      activeAria: "page",
      onClick: onOpenSkills,
      active: Boolean(isSkillsActive),
    });
  }
  if (onOpenSites) {
    secondaryItems.push({
      id: "sites",
      testId: "sites-nav",
      fullName: "网站",
      productControl: true,
      activeAria: "page",
      onClick: onOpenSites,
      active: Boolean(sitesActive),
    });
  }
  if (onOpenExperts) {
    secondaryItems.push({
      id: "experts",
      testId: "experts-nav",
      fullName: "专家",
      featureId: PRODUCT_CAPABILITIES.agents.id,
      activeAria: "page",
      onClick: onOpenExperts,
      active: Boolean(isExpertsActive),
    });
  }

  if (primaryItems.length === 0 && secondaryItems.length === 0) return null;

  const activeSecondary = secondaryItems.find((item) => item.active);
  const collapsedSecondaryBadgeCount = secondaryItems.reduce(
    (sum, item) =>
      sum +
      (typeof item.badgeCount === "number" && Number.isFinite(item.badgeCount) && item.badgeCount > 0
        ? Math.floor(item.badgeCount)
        : 0),
    0,
  );
  const collapsedSecondaryBadgeTone: WorkspaceBadgeTone | null =
    collapsedSecondaryBadgeCount <= 0
      ? null
      : secondaryItems.some((item) => (item.badgeCount ?? 0) > 0 && item.badgeTone === "danger")
        ? "danger"
        : secondaryItems.some((item) => (item.badgeCount ?? 0) > 0 && item.badgeTone === "warning")
          ? "warning"
          : "accent";

  const handleToggleCollapsed = () => {
    const next = !collapsed;
    setCollapsed(next);
    writeWorkspaceCollapsed(isMobile, next);
    lastReportedRef.current = next;
    onCollapsedChange?.(next);
  };

  return (
    <>
      {primaryItems.map((item) => (
        <WorkspaceNavRow key={item.id} item={item} />
      ))}

      {secondaryItems.length > 0 && (
        <div
          className={cn(primaryItems.length > 0 ? "mt-2" : "mt-1.5", "flex flex-col gap-0.5")}
          data-testid="sidebar-group-workspace"
          data-workspace-collapsed={collapsed ? "true" : "false"}
        >
          <button
            type="button"
            data-product-control
            data-testid="workspace-section-toggle"
            aria-expanded={!collapsed}
            onClick={handleToggleCollapsed}
            className="oc-mobile-target group/sec flex min-h-6 w-fit items-center gap-1 rounded-md px-2.5 text-left text-caption font-medium tracking-wide text-faint outline-none transition-colors hover:text-muted focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
          >
            <span>更多工具</span>
            {collapsed && collapsedSecondaryBadgeTone && (
              <span
                data-testid="workspace-collapsed-badge-dot"
                data-badge-tone={collapsedSecondaryBadgeTone}
                title={`更多工具中有 ${collapsedSecondaryBadgeCount} 项待处理`}
                aria-label={`更多工具中有 ${collapsedSecondaryBadgeCount} 项待处理`}
                className={cn(
                  "oc-alive-dot size-1.5 shrink-0 rounded-full",
                  badgeDotClass(collapsedSecondaryBadgeTone),
                )}
              />
            )}
            {collapsed && activeSecondary && (
              <span className="text-micro font-normal text-muted">
                · {activeSecondary.fullName}
              </span>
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
            <div className="flex flex-col gap-0.5">
              {secondaryItems.map((item) => (
                <WorkspaceNavRow key={item.id} item={item} />
              ))}
            </div>
          )}
        </div>
      )}
    </>
  );
}
