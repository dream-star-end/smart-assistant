import {
  Bot,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  LogOut,
  Menu,
  MessageSquare,
  PanelLeftClose,
  PanelLeftOpen,
  Search,
  Shield,
  X,
} from "lucide-react";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { LazyBoundary } from "../components/ChunkErrorBoundary";
import { ThemeToggle } from "../components/ThemeToggle";
import { Avatar, Badge, IconButton, Sheet, Skeleton } from "../components/ui";
import { type Theme, useTheme } from "../hooks/useTheme";
import { getGovernanceOverview } from "../lib/api/governanceApi";
import { ApiError } from "../lib/api/http";
import { cn } from "../lib/utils";
import type { User } from "../lib/types";
import { adminSession } from "./auth";
import { AdminCommandPalette, recordRecentAdminTab } from "./components/AdminCommandPalette";
import { AdminCopilotDrawer } from "./components/AdminCopilotDrawer";
import { AdminHubBar } from "./components/AdminHubBar";
import { setAdminCopilotLaunchUserId } from "./lib/adminCopilotLaunch";
import { getVisibleAdminGroups, getVisibleAdminPage } from "./registry";
import { useAdminRoute } from "./router";
import {
  type AdminPageMeta,
  type AdminSimpleGroup,
  countAdvancedAdminPages,
  getSimpleAdminGroupMetas,
} from "./routesMeta";

/** 侧栏「简洁模式」偏好键：默认 "1"（简洁），"0" 为完整高级菜单。 */
export const ADMIN_NAV_SIMPLE_STORAGE_KEY = "oc_admin_nav_simple";

/** 桌面侧栏折叠态偏好键："1" 为收起，默认展开。 */
export const ADMIN_NAV_COLLAPSED_STORAGE_KEY = "oc_admin_nav_collapsed";

function readNavSimple(): boolean {
  try {
    return window.localStorage.getItem(ADMIN_NAV_SIMPLE_STORAGE_KEY) !== "0";
  } catch {
    return true;
  }
}

/** 简洁 / 完整双态侧栏偏好（localStorage 持久化，不可用时退化为内存态，默认简洁）。 */
function useAdminNavSimple(): [boolean, () => void] {
  const [simple, setSimple] = useState<boolean>(readNavSimple);
  const toggle = useCallback(() => {
    setSimple((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem(ADMIN_NAV_SIMPLE_STORAGE_KEY, next ? "1" : "0");
      } catch {
        // 隐私模式等不可写场景：仅保留本次会话内存态
      }
      return next;
    });
  }, []);
  return [simple, toggle];
}

function readNavCollapsed(): boolean {
  try {
    return window.localStorage.getItem(ADMIN_NAV_COLLAPSED_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

/** 桌面侧栏折叠态偏好（localStorage 持久化）。 */
function useAdminNavCollapsed(): [boolean, (next: boolean) => void] {
  const [collapsed, setCollapsedState] = useState<boolean>(readNavCollapsed);
  const setCollapsed = useCallback((next: boolean) => {
    setCollapsedState(next);
    try {
      window.localStorage.setItem(ADMIN_NAV_COLLAPSED_STORAGE_KEY, next ? "1" : "0");
    } catch {
      // 隐私模式等不可写场景：仅保留本次会话内存态
    }
  }, []);
  return [collapsed, setCollapsed];
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  const role = target.getAttribute("role");
  return role === "textbox" || role === "combobox" || role === "searchbox";
}

/** 懒块下载期的页面骨架（LazyBoundary fallback）。 */
function PageSkeleton() {
  return (
    <div className="flex flex-col gap-6">
      <div className="flex items-center gap-3 border-b border-border/80 pb-3.5">
        <Skeleton className="size-9 shrink-0 rounded-xl" />
        <div className="flex flex-col gap-2">
          <Skeleton className="h-5 w-44" />
          <Skeleton className="h-3.5 w-64" />
        </div>
      </div>
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        {Array.from({ length: 4 }).map((_, i) => (
          <div key={i} className="oc-surface-card flex flex-col gap-3 rounded-xl p-4">
            <Skeleton className="h-3.5 w-20" />
            <Skeleton className="h-7 w-28" />
            <Skeleton className="h-3 w-16" />
          </div>
        ))}
      </div>
      <div className="oc-surface-card rounded-xl p-4">
        <Skeleton className="h-64 w-full rounded-lg" />
      </div>
    </div>
  );
}

/** 品牌标头（桌面侧栏与移动抽屉共用；折叠态将展开按钮整合进同一行，避免多一条横线）。 */
function BrandMarkHeader({
  collapsed = false,
  onExpand,
  action,
}: {
  collapsed?: boolean;
  onExpand?: () => void;
  action?: ReactNode;
}) {
  if (collapsed) {
    return (
      <div className="flex h-14 shrink-0 items-center justify-center border-b border-border/70 px-2">
        <button
          type="button"
          onClick={onExpand}
          title="展开导航栏"
          aria-label="展开导航栏"
          className="oc-btn-tactile oc-btn-accent-craft group flex size-9 items-center justify-center rounded-lg bg-accent text-accent-fg outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <Shield size={16} strokeWidth={2.1} className="group-hover:hidden group-focus-visible:hidden" aria-hidden="true" />
          <PanelLeftOpen size={16} strokeWidth={2} className="hidden group-hover:block group-focus-visible:block" aria-hidden="true" />
        </button>
      </div>
    );
  }

  return (
    <div className="flex h-14 shrink-0 items-center gap-2.5 border-b border-border/70 px-4">
      <span
        className="oc-btn-accent-craft flex size-8 shrink-0 items-center justify-center rounded-lg bg-accent text-accent-fg"
        aria-hidden="true"
      >
        <Shield size={16} strokeWidth={2.1} />
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5">
          <span className="truncate text-section font-semibold tracking-tight text-fg">
            管理后台
          </span>
          <span className="oc-badge-craft rounded-full bg-accent-soft px-1.5 py-0.5 text-micro font-semibold uppercase tracking-wider text-accent">
            Admin
          </span>
        </div>
      </div>
      {action}
    </div>
  );
}

function useGovernanceNavProbe(user: User | null): { enabled: boolean; pendingCount: number } {
  const [enabled, setEnabled] = useState(false);
  const [pendingCount, setPendingCount] = useState(0);
  const userId = user?.id != null ? String(user.id) : "";
  useEffect(() => {
    // B8: 仅对个人版管理员 uid=3 在会话挂载后探测一次，非 uid3 零探测请求；切 tab 不重复探测。
    if (userId !== "3") {
      setEnabled(false);
      setPendingCount(0);
      return undefined;
    }
    const controller = new AbortController();
    void getGovernanceOverview(adminSession, controller.signal)
      .then((overview) => {
        if (controller.signal.aborted) return;
        const ok = Boolean(overview?.enabled);
        setEnabled(ok);
        setPendingCount(ok && Array.isArray(overview?.pendingApprovals) ? overview.pendingApprovals.length : 0);
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        if (err instanceof ApiError && (err.status === 404 || err.status === 403)) {
          setEnabled(false);
          setPendingCount(0);
        }
      });
    return () => controller.abort();
  }, [userId]);
  return { enabled, pendingCount };
}

function NavItem({
  page: p,
  active,
  collapsed,
  pendingBadge,
  onNavigate,
  transient = false,
  hubParent = false,
}: {
  page: AdminPageMeta;
  active: boolean;
  collapsed: boolean;
  pendingBadge: number;
  onNavigate: (tab: string) => void;
  /** 简洁模式下临时附带显示的低频页。 */
  transient?: boolean;
  /** 当前低频页所属聚合组的主入口（弱高亮）。 */
  hubParent?: boolean;
}) {
  const Icon = p.icon;
  const badgeText = pendingBadge > 99 ? "99+" : String(pendingBadge);
  const tooltip = pendingBadge > 0
    ? `${p.title}（${pendingBadge} 项待拍板）${p.desc ? ` · ${p.desc}` : ""}`
    : collapsed
      ? `${p.title}${p.desc ? ` · ${p.desc}` : ""}`
      : p.desc;
  return (
    <button
      type="button"
      onClick={() => onNavigate(p.key)}
      aria-current={active ? "page" : undefined}
      title={tooltip}
      className={cn(
        "oc-btn-tactile group relative flex items-center rounded-lg text-left text-body outline-none transition-all focus-visible:ring-2 focus-visible:ring-ring",
        collapsed ? "justify-center p-1.5" : "gap-2.5 px-2 py-1.5",
        active
          ? "bg-sidebar-active font-semibold text-fg shadow-sidebar-active"
          : hubParent
            ? "font-medium text-fg hover:bg-hover"
            : "font-medium text-muted hover:bg-hover hover:text-fg",
      )}
    >
      {active && !collapsed && (
        <span aria-hidden="true" className="absolute inset-y-1.5 left-0 w-[3px] rounded-r-full bg-accent" />
      )}
      <span
        className={cn(
          "flex size-7 shrink-0 items-center justify-center rounded-md transition-colors",
          active ? "oc-icon-badge oc-icon-badge-accent" : "text-muted group-hover:bg-hover/80 group-hover:text-fg",
        )}
      >
        <Icon size={15} strokeWidth={active ? 2.1 : 1.85} className="shrink-0" />
      </span>
      {!collapsed && <span className="min-w-0 flex-1 truncate">{p.title}</span>}
      {transient && !collapsed && pendingBadge <= 0 && (
        <Badge tone="neutral" size="sm" className="ml-auto shrink-0">
          高级
        </Badge>
      )}
      {pendingBadge > 0 &&
        (collapsed ? (
          <span aria-label={`${pendingBadge} 项待拍板`} className="absolute right-1 top-1 size-2 rounded-full bg-danger" />
        ) : (
          <Badge tone="danger" size="sm" aria-label={`${pendingBadge} 项待拍板`} className="ml-auto shrink-0 tabular-nums">
            {badgeText}
          </Badge>
        ))}
    </button>
  );
}

/** 分组导航列表（桌面 sidebar 与移动 Sheet 抽屉共用）。简洁模式仅渲染 5 个白话分组。 */
function NavList({
  activeTab,
  onNavigate,
  collapsed = false,
  governanceEnabled = false,
  governancePendingCount = 0,
  simple = false,
  onToggleSimple,
}: {
  activeTab: string;
  onNavigate: (tab: string) => void;
  collapsed?: boolean;
  governanceEnabled?: boolean;
  governancePendingCount?: number;
  simple?: boolean;
  onToggleSimple?: () => void;
}) {
  type NavGroup = {
    group: string;
    pages: AdminPageMeta[];
    transientKey?: string;
    transientParentKey?: string;
  };
  const visibleGroups: NavGroup[] = (
    simple
      ? getSimpleAdminGroupMetas({ selfhostGovernance: governanceEnabled, activeTab })
      : getVisibleAdminGroups({ selfhostGovernance: governanceEnabled })
  ).filter(({ pages }) => pages.length > 0);
  const advancedCount = countAdvancedAdminPages({ selfhostGovernance: governanceEnabled });
  const toggleLabel = simple ? `展开全部菜单（+${advancedCount}）` : "切回简洁导航";
  const ToggleIcon = simple ? ChevronsUpDown : ChevronsDownUp;

  return (
    <nav
      aria-label="管理导航"
      data-nav-mode={simple ? "simple" : "full"}
      className={cn("flex flex-col", collapsed ? "gap-3 px-2 py-3" : "gap-4 px-2.5 py-3.5")}
    >
      {visibleGroups.map(({ group, pages, transientKey, transientParentKey }, groupIndex) => (
        <div key={group} className="flex flex-col gap-0.5">
          {collapsed ? (
            groupIndex > 0 && <div className="mx-2 my-1 h-px bg-border/80" aria-hidden="true" />
          ) : (
            <p className="px-2.5 pb-1 pt-0.5 text-caption font-semibold uppercase tracking-wider text-faint">{group}</p>
          )}
          {pages.map((p) => (
            <NavItem
              key={p.key}
              page={p}
              active={p.key === activeTab}
              collapsed={collapsed}
              pendingBadge={p.key === "governance" ? governancePendingCount : 0}
              onNavigate={onNavigate}
              transient={p.key === transientKey}
              hubParent={p.key === transientParentKey}
            />
          ))}
        </div>
      ))}
      {onToggleSimple && (simple ? advancedCount > 0 : true) && (
        <div className={cn("border-t border-border/70", collapsed ? "pt-2" : "pt-3")}>
          <button
            type="button"
            onClick={onToggleSimple}
            aria-pressed={!simple}
            title={toggleLabel}
            aria-label={collapsed ? toggleLabel : undefined}
            className={cn(
              "oc-btn-tactile flex w-full items-center rounded-lg text-left text-meta font-medium text-muted outline-none transition-colors hover:bg-hover hover:text-fg focus-visible:ring-2 focus-visible:ring-ring max-sm:min-h-11",
              collapsed ? "justify-center p-1.5" : "gap-2.5 px-2 py-2",
            )}
          >
            <span className="flex size-7 shrink-0 items-center justify-center rounded-md">
              <ToggleIcon size={15} strokeWidth={1.85} />
            </span>
            {!collapsed && <span className="min-w-0 flex-1 truncate">{toggleLabel}</span>}
          </button>
        </div>
      )}
    </nav>
  );
}

/** 侧栏底部：用户卡片 + 返回工作台 + 主题 + 登出。主题为受控（唯一权威在 AdminShell）。 */
function SidebarFooter({
  user,
  onLogout,
  theme,
  onCycleTheme,
  collapsed = false,
}: {
  user: User | null;
  onLogout: () => void;
  theme: Theme;
  onCycleTheme: () => void;
  collapsed?: boolean;
}) {
  const displayName = user?.displayName?.trim() || "";
  const email = user?.email?.trim() || "";
  const name = displayName || email || "管理员";
  const subtitle =
    displayName && email && displayName.toLowerCase() !== email.toLowerCase()
      ? email
      : "系统管理员";
  const initial = name.slice(0, 1).toUpperCase();

  if (collapsed) {
    return (
      <div className="flex flex-col items-center gap-1.5 border-t border-border/70 px-2 py-3">
        <span className="oc-avatar-ring rounded-full" title={`${name} (${subtitle})`}>
          <Avatar size="sm" src={user?.avatarUrl ?? undefined} fallback={initial} />
        </span>
        <a
          href="/"
          title="返回工作台"
          aria-label="返回工作台"
          className="oc-icon-btn-tactile flex size-8 items-center justify-center rounded-lg text-muted outline-none hover:bg-hover hover:text-fg focus-visible:ring-2 focus-visible:ring-ring"
        >
          <MessageSquare size={16} />
        </a>
        <ThemeToggle theme={theme} onCycle={onCycleTheme} />
        <IconButton onClick={onLogout} title="登出" aria-label="登出" variant="danger" shape="square">
          <LogOut size={16} />
        </IconButton>
      </div>
    );
  }

  return (
    <div className="border-t border-border/70 p-2.5">
      <div className="oc-surface-card rounded-xl p-2.5">
        <div className="flex items-center gap-2.5">
          <span className="oc-avatar-ring shrink-0 rounded-full">
            <Avatar size="sm" src={user?.avatarUrl ?? undefined} fallback={initial} />
          </span>
          <div className="min-w-0 flex-1">
            <p className="truncate text-body font-semibold text-fg">{name}</p>
            <p className="truncate text-caption text-faint">{subtitle}</p>
          </div>
        </div>
        <div className="mt-2.5 flex items-center gap-1.5 border-t border-border/60 pt-2">
          <a
            href="/"
            title="返回工作台"
            className="oc-btn-tactile oc-btn-secondary-craft flex h-8 flex-1 items-center justify-center gap-1.5 rounded-lg px-2.5 text-meta font-medium text-fg outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <MessageSquare size={14} className="shrink-0 text-accent" />
            <span className="truncate">返回工作台</span>
          </a>
          <ThemeToggle theme={theme} onCycle={onCycleTheme} />
          <IconButton onClick={onLogout} title="登出" aria-label="登出" variant="danger" shape="square">
            <LogOut size={16} />
          </IconButton>
        </div>
      </div>
    </div>
  );
}

/**
 * 管理后台外壳。
 *  - 桌面(md+)：左侧可折叠 sidebar（品牌标头 + 分组导航 + 浮起选中卡与陶土饰条 + 底部用户卡）+ 顶部轻量面包屑与全局工具栏。
 *  - 移动(<768px)：顶部磨砂栏（汉堡 + 当前页标题 + 工具按钮）+ Sheet 抽屉导航。
 * 内容区 max-w 约束 + 独立纵向滚动（切页自动回顶）；页面懒块经 LazyBoundary（Suspense + chunk 失败兜底）。
 */
export function AdminShell({ user, onLogout }: { user: User | null; onLogout: () => void }) {
  const gov = useGovernanceNavProbe(user);
  const { tab, navigate } = useAdminRoute({ selfhostGovernance: gov.enabled });
  // 主题唯一权威源:本处调一次 useTheme,下传给桌面/移动两处 footer,避免两套并行镜像。
  const { theme, cycle } = useTheme();
  const [navOpen, setNavOpen] = useState(false);
  const [collapsed, setCollapsed] = useAdminNavCollapsed();
  const [navSimple, toggleNavSimple] = useAdminNavSimple();
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [copilotOpen, setCopilotOpen] = useState(false);
  const mainRef = useRef<HTMLElement>(null);
  const page = getVisibleAdminPage(tab, { selfhostGovernance: gov.enabled });
  const PageComponent = page.Component;
  const breadcrumbGroup: AdminSimpleGroup | string | undefined =
    (navSimple ? (page as Partial<AdminPageMeta>).simpleGroup : undefined) ?? page.group;

  const go = useCallback((next: string) => { navigate(next); setNavOpen(false); }, [navigate]);

  // 切页复位 admin <main> 滚动位置，并记录到 ⌘K 最近访问。
  useEffect(() => {
    if (mainRef.current) mainRef.current.scrollTop = 0;
    recordRecentAdminTab(tab);
  }, [tab]);

  // 全局快捷键：⌘K/Ctrl+K 唤起快捷面板；`/`（非输入框焦点时）聚焦当前页搜索框。
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.altKey) return;
      if (!e.shiftKey && (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setCopilotOpen(false);
        setPaletteOpen((prev) => !prev);
        return;
      }
      if (
        !e.metaKey &&
        !e.ctrlKey &&
        !e.shiftKey &&
        e.key === "/" &&
        !paletteOpen &&
        !copilotOpen &&
        !isEditableTarget(e.target)
      ) {
        const searchEl =
          mainRef.current?.querySelector<HTMLInputElement>('[data-admin-search="true"]:not([disabled])') ??
          document.querySelector<HTMLInputElement>('[data-admin-search="true"]:not([disabled])');
        if (searchEl) {
          e.preventDefault();
          searchEl.focus();
          searchEl.select?.();
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [paletteOpen, copilotOpen]);

  const openCopilot = useCallback(() => setCopilotOpen(true), []);
  useEffect(() => {
    setAdminCopilotLaunchUserId(user?.id ?? null);
    return () => setAdminCopilotLaunchUserId(null);
  }, [user?.id]);

  return (
    <div className="flex h-dvh overflow-hidden bg-bg text-fg">
      {/* 桌面 sidebar */}
      <aside
        className={cn(
          "hidden shrink-0 flex-col border-r border-border bg-sidebar transition-[width] duration-200 ease-out md:flex",
          collapsed ? "w-[68px]" : "w-64",
        )}
      >
        <BrandMarkHeader
          collapsed={collapsed}
          onExpand={() => setCollapsed(false)}
          action={
            !collapsed ? (
              <IconButton
                onClick={() => setCollapsed(true)}
                title="收起导航栏"
                aria-label="收起导航栏"
                shape="square"
                className="oc-icon-btn-tactile size-7 text-muted hover:text-fg"
              >
                <PanelLeftClose size={15} />
              </IconButton>
            ) : undefined
          }
        />
        <div className="sidebar-scroll-fade min-h-0 flex-1 overflow-y-auto">
          <NavList
            activeTab={tab}
            onNavigate={go}
            collapsed={collapsed}
            governanceEnabled={gov.enabled}
            governancePendingCount={gov.pendingCount}
            simple={navSimple}
            onToggleSimple={toggleNavSimple}
          />
        </div>
        <SidebarFooter
          user={user}
          onLogout={onLogout}
          theme={theme}
          onCycleTheme={cycle}
          collapsed={collapsed}
        />
      </aside>

      {/* 移动抽屉 */}
      <Sheet open={navOpen} onOpenChange={setNavOpen} side="left" srTitle="管理导航" overlayClassName="md:hidden">
        <BrandMarkHeader
          action={
            <IconButton
              onClick={() => setNavOpen(false)}
              title="关闭导航"
              aria-label="关闭导航"
              shape="square"
              className="ml-auto size-11"
            >
              <X size={18} />
            </IconButton>
          }
        />
        <div className="sidebar-scroll-fade min-h-0 flex-1 overflow-y-auto">
          <NavList
            activeTab={tab}
            onNavigate={go}
            governanceEnabled={gov.enabled}
            governancePendingCount={gov.pendingCount}
            simple={navSimple}
            onToggleSimple={toggleNavSimple}
          />
        </div>
        <SidebarFooter user={user} onLogout={onLogout} theme={theme} onCycleTheme={cycle} />
      </Sheet>

      {/* 内容区 */}
      <div className="flex min-w-0 flex-1 flex-col">
        {/* 顶部磨砂操作条（轻量面包屑定位 + 全局工具按钮，不与 PageHeader 复读） */}
        <header className="oc-surface-glass sticky top-0 z-[var(--z-header)] flex h-14 shrink-0 items-center justify-between gap-3 border-x-0 border-t-0 px-3 md:px-8">
          <div className="flex min-w-0 items-center gap-2">
            <IconButton
              onClick={() => setNavOpen(true)}
              title="导航"
              aria-label="打开导航"
              shape="square"
              className="md:hidden"
            >
              <Menu size={18} />
            </IconButton>
            <div className="flex min-w-0 items-center gap-1.5">
              {breadcrumbGroup && (
                <>
                  <span className="hidden text-meta font-medium text-faint sm:inline">
                    {breadcrumbGroup}
                  </span>
                  <ChevronRight size={13} aria-hidden="true" className="hidden shrink-0 text-faint/70 sm:inline" />
                </>
              )}
              <span className="truncate text-section font-semibold tracking-tight text-fg">
                {page.title}
              </span>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-1.5 sm:gap-2">
            <button
              type="button"
              onClick={() => setPaletteOpen(true)}
              aria-label="搜索功能 / 快捷跳转 (⌘K)"
              aria-keyshortcuts="Meta+K Control+K"
              title="搜索功能 / 快捷跳转 (⌘K)"
              className="oc-btn-tactile oc-btn-secondary-craft inline-flex size-11 items-center justify-center gap-1.5 rounded-lg text-meta font-medium text-muted outline-none hover:text-fg focus-visible:ring-2 focus-visible:ring-ring sm:h-8 sm:w-auto sm:px-2.5"
            >
              <Search size={14} className="shrink-0" />
              <span className="hidden lg:inline">搜索功能 / 快捷跳转</span>
              <kbd className="hidden rounded border border-border px-1 text-caption text-faint sm:inline">⌘K</kbd>
            </button>
            <button
              type="button"
              onClick={openCopilot}
              aria-label="AI 运维专家"
              title="AI 运维专家：一键运维剧本与白话指令"
              className="oc-btn-tactile oc-btn-accent-craft inline-flex size-11 items-center justify-center gap-1.5 rounded-lg bg-accent text-meta font-semibold text-accent-fg outline-none focus-visible:ring-2 focus-visible:ring-ring sm:h-8 sm:w-auto sm:px-2.5"
            >
              <Bot size={14} className="shrink-0" />
              <span className="hidden sm:inline">AI 运维专家</span>
            </button>
            <div className="md:hidden">
              <ThemeToggle theme={theme} onCycle={cycle} />
            </div>
          </div>
        </header>

        <main ref={mainRef} className="min-h-0 flex-1 overflow-y-auto">
          <div className="mx-auto w-full max-w-[1440px] px-4 py-5 md:px-8 md:py-6">
            {/* 聚合子导航条放在错误边界之外：某页崩溃时仍可一键切到同域其它子功能。 */}
            <AdminHubBar currentTab={tab} onNavigate={go} selfhostGovernance={gov.enabled} />
            {/* key=tab 同时给边界：某页渲染崩溃只拦住该页，切到别的 tab 时边界随之重置。 */}
            <LazyBoundary key={tab} fallback={<PageSkeleton />}>
              {/* key=tab：切页强制重挂载，页面各自的 useAdminPoll/图表得到干净生命周期。 */}
              <PageComponent key={tab} />
            </LazyBoundary>
          </div>
        </main>
      </div>

      <AdminCommandPalette
        open={paletteOpen}
        onOpenChange={setPaletteOpen}
        onNavigate={go}
        activeTab={tab}
        selfhostGovernance={gov.enabled}
        onOpenCopilot={openCopilot}
        theme={theme}
        onCycleTheme={cycle}
        navSimple={navSimple}
        onToggleNavSimple={toggleNavSimple}
      />
      <AdminCopilotDrawer open={copilotOpen} onOpenChange={setCopilotOpen} activeTab={tab} />
    </div>
  );
}
