import { ChevronDown, ChevronUp, FolderOpen, Puzzle, Sparkles, Users } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { PRODUCT_CAPABILITIES } from "../../lib/productCapabilities";
import { cn } from "../../lib/utils";
import { AtelierIcon } from "../ui/AtelierIcons";
import "./sidebarRedesign.css";

export const SIDEBAR_WORKSPACE_MODE_STORAGE_KEY = "oc_v5_sidebar_workspace_mode_v1";
export const SIDEBAR_MOBILE_WORKSPACE_MODE_STORAGE_KEY = "oc_v5_sidebar_workspace_mode_mobile_v1";

export type WorkspaceDisplayMode = "dock" | "bento";

type WorkspaceItemId = "library" | "tasks" | "sites" | "experts" | "skills" | "plugins";
type WorkspaceTone = "amber" | "blue" | "green" | "indigo" | "purple" | "lime";

type WorkspaceLauncherItem = {
  id: WorkspaceItemId;
  testId: string;
  fullName: string;
  shortName: string;
  sub: string;
  tone: WorkspaceTone;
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
  onModeChange?: (mode: WorkspaceDisplayMode) => void;
};

function workspaceModeStorageKey(isMobile: boolean): string {
  return isMobile ? SIDEBAR_MOBILE_WORKSPACE_MODE_STORAGE_KEY : SIDEBAR_WORKSPACE_MODE_STORAGE_KEY;
}

function defaultWorkspaceMode(isMobile: boolean): WorkspaceDisplayMode {
  return isMobile ? "dock" : "bento";
}

export function readWorkspaceMode(isMobile: boolean): WorkspaceDisplayMode {
  const fallback = defaultWorkspaceMode(isMobile);
  try {
    const raw = localStorage.getItem(workspaceModeStorageKey(isMobile));
    if (raw === "dock" || raw === "bento") return raw;
    return fallback;
  } catch {
    return fallback;
  }
}

export function writeWorkspaceMode(isMobile: boolean, mode: WorkspaceDisplayMode): void {
  try {
    localStorage.setItem(workspaceModeStorageKey(isMobile), mode);
  } catch {
    /* private mode / quota */
  }
}

function renderWorkspaceIcon(id: WorkspaceItemId, size: number): ReactNode {
  switch (id) {
    case "library":
      return <FolderOpen size={size} strokeWidth={1.75} aria-hidden />;
    case "tasks":
      return <AtelierIcon name="tasks" size={size} />;
    case "sites":
      return <AtelierIcon name="sites" size={size} />;
    case "experts":
      return <Users size={size} strokeWidth={1.75} aria-hidden />;
    case "skills":
      return <Sparkles size={size} strokeWidth={1.75} aria-hidden />;
    case "plugins":
      return <Puzzle size={size} strokeWidth={1.75} aria-hidden />;
  }
}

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
  onModeChange,
}: WorkspaceLauncherProps) {
  const [prevIsMobile, setPrevIsMobile] = useState(isMobile);
  const [mode, setMode] = useState<WorkspaceDisplayMode>(() => readWorkspaceMode(isMobile));

  if (prevIsMobile !== isMobile) {
    setPrevIsMobile(isMobile);
    const nextMode = readWorkspaceMode(isMobile);
    if (nextMode !== mode) {
      setMode(nextMode);
    }
  }

  const lastReportedModeRef = useRef<WorkspaceDisplayMode>(mode);
  useEffect(() => {
    if (lastReportedModeRef.current !== mode) {
      lastReportedModeRef.current = mode;
      onModeChange?.(mode);
    }
  }, [mode, onModeChange]);

  const items: WorkspaceLauncherItem[] = [];
  if (onOpenLibrary) {
    items.push({
      id: "library",
      testId: "library-nav",
      fullName: "资料库",
      shortName: "资料",
      sub: "文件与产物",
      tone: "amber",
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
      shortName: "任务",
      sub: "待办与定时",
      tone: "blue",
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
      shortName: "网站",
      sub: "已部署应用",
      tone: "green",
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
      shortName: "专家",
      sub: "智能体团队",
      tone: "indigo",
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
      shortName: "技能",
      sub: "常用能力包",
      tone: "purple",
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
      shortName: "插件",
      sub: "外部连接器",
      tone: "lime",
      productFeature: PRODUCT_CAPABILITIES.connectors.id,
      activeAria: "page",
      onClick: onOpenPlugins,
      active: Boolean(isPluginsActive),
    });
  }

  if (items.length === 0) return null;

  const isBento = mode === "bento";

  const handleToggleMode = () => {
    const next: WorkspaceDisplayMode = isBento ? "dock" : "bento";
    setMode(next);
    writeWorkspaceMode(isMobile, next);
    lastReportedModeRef.current = next;
    onModeChange?.(next);
  };

  return (
    <div
      className="mt-2 flex flex-col gap-1.5"
      data-testid="sidebar-group-workspace"
      data-workspace-mode={mode}
    >
      <div className="flex items-center justify-between gap-2 px-0.5">
        <span className="select-none text-caption font-semibold tracking-wide text-faint">工作台</span>
        <button
          type="button"
          data-product-control
          data-testid="workspace-mode-toggle"
          aria-expanded={isBento}
          onClick={handleToggleMode}
          className="inline-flex items-center gap-0.5 rounded-sm px-1.5 py-0.5 text-[10.5px] font-medium text-faint outline-none transition-colors hover:bg-hover hover:text-fg focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
        >
          <span>{isBento ? "收为精简栏" : "展开卡片"}</span>
          {isBento ? (
            <ChevronUp size={11} strokeWidth={1.9} aria-hidden />
          ) : (
            <ChevronDown size={11} strokeWidth={1.9} aria-hidden />
          )}
        </button>
      </div>

      {mode === "dock" ? (
        <div
          className="oc-ws-dock-bar oc-ws-card-elev grid gap-[3px] rounded-xl bg-surface p-[5px]"
          style={{ gridTemplateColumns: `repeat(${items.length}, minmax(0, 1fr))` }}
        >
          {items.map((item) => (
            <button
              key={item.id}
              type="button"
              data-testid={item.testId}
              data-product-feature={item.productFeature}
              data-product-control={item.productControl ? true : undefined}
              data-active={item.active ? "true" : undefined}
              aria-label={item.fullName}
              title={item.fullName}
              aria-current={item.active ? item.activeAria : undefined}
              onClick={item.onClick}
              className={cn(
                "oc-btn-tactile group flex min-w-0 flex-col items-center justify-center gap-1 rounded-lg border border-transparent px-0.5 pb-[5px] pt-1.5 text-muted outline-none transition-colors hover:bg-hover hover:text-fg focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11",
                item.active && "border-border-strong bg-sidebar-active text-fg shadow-sidebar-active",
              )}
            >
              <span
                className={cn(
                  "flex size-7 shrink-0 items-center justify-center rounded-lg transition-transform duration-150 group-hover:-translate-y-0.5",
                  `oc-ws-tone-${item.tone}`,
                )}
                aria-hidden="true"
              >
                {renderWorkspaceIcon(item.id, 15)}
              </span>
              <span
                className={cn(
                  "max-w-full truncate text-[10.5px] leading-tight",
                  item.active ? "font-semibold text-fg" : "font-medium",
                )}
              >
                {item.shortName}
              </span>
            </button>
          ))}
        </div>
      ) : (
        <div className="grid grid-cols-2 gap-1.5">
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
                  "oc-ws-card-elev oc-btn-tactile flex min-w-0 items-center gap-2 rounded-[10px] border border-transparent bg-surface px-[9px] py-[7px] text-left text-fg outline-none transition-[background-color,border-color,box-shadow,transform] duration-150 hover:-translate-y-0.5 hover:border-border-strong focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11",
                  isOddLast && "col-span-2",
                  item.active && "border-border-strong bg-sidebar-active shadow-sidebar-active",
                )}
              >
                <span
                  className={cn(
                    "flex size-[26px] shrink-0 items-center justify-center rounded-[7px]",
                    `oc-ws-tone-${item.tone}`,
                  )}
                  aria-hidden="true"
                >
                  {renderWorkspaceIcon(item.id, 14)}
                </span>
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="truncate text-[12px] font-semibold leading-tight text-fg">
                    {item.fullName}
                  </span>
                  <span className="mt-px truncate text-[10px] leading-tight text-faint">
                    {item.sub}
                  </span>
                </span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
