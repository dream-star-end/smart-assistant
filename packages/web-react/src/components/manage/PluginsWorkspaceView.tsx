import "../../styles/workspace-store.css";
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  CircleHelp,
  Compass,
  Link2,
  Plug,
  Plus,
  Rocket,
  SlidersHorizontal,
  Sparkles,
} from "lucide-react";
import {
  type ComponentProps,
  type ComponentType,
  useCallback,
  useEffect,
  useState,
} from "react";
import type { PluginAiAssistMode } from "../../lib/chatCreateTemplates";
import { useDeveloperMode } from "../../lib/developerMode";
import { PRODUCT_CAPABILITIES, type ProductFeatureId } from "../../lib/productCapabilities";
import type { AuthSession } from "../../lib/types";
import { cn } from "../../lib/utils";
import type { ConnectorsTab as ConnectorsTabComponent } from "../settings/ConnectorsTab";
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  EmptyState,
  HeaderSlotProvider,
  IconButton,
  Tooltip,
  WorkspacePageShell,
} from "../ui";
import { WorkspaceMobileSearchToggle, WorkspaceSearchBox } from "../ui/WorkspaceFilterBar";
import { useWorkspaceSearchAndTabs } from "../ui/useWorkspaceSearchAndTabs";
import { CodexNativeEntry } from "./CodexNativeEntry";
import { WorkspaceActionMenuItem } from "./WorkspaceHeaderPrimitives";

const PLUGIN_WORKSPACE_AUTH_KEY = Symbol.for("openclaude.pluginsWorkspace.auth");

type AuthCarryingElement = HTMLElement & {
  [PLUGIN_WORKSPACE_AUTH_KEY]?: AuthSession | null;
};

export interface PluginsWorkspaceViewProps {
  auth: AuthSession | null;
  autoAuthorizePluginSlug?: string | null;
  onAutoAuthorizeConsumed?: () => void;
  onAskInChat?: (text: string) => void;
  onOpenMobileNav?: () => void;
  sidebarCollapsed?: boolean;
  onExpandSidebar?: () => void;
  sessionUnreadCount?: number;
  onOpenHelp?: (featureId: ProductFeatureId) => void;
  onRequireLogin?: () => void;
  /** 由 F5 组合层（appLazyViews）注入，严格守住 web-domain-manage 与 web-domain-settings 的 F4 分层边界。 */
  ConnectorsComponent?: ComponentType<ComponentProps<typeof ConnectorsTabComponent>>;
}

/**
 * 独立 `/plugins` 消费级插件工作区（与「技能」「专家」视觉语言完全统一）：
 * - 顶栏：页面标题「插件」+ 胶囊搜索框 + 主按钮「+ 添加插件」下拉菜单（AI 帮我接入 / AI 帮我发布 / 粘贴 MCP / 高级管理）+ 帮助钮；
 * - 主体：注入 `ConnectorsTab`（layout="workspace"），承载「我的插件」独立入口卡、即装即用精选流、AI 轻弹窗与精简详情页。
 */
export function PluginsWorkspaceView({
  auth,
  autoAuthorizePluginSlug,
  onAutoAuthorizeConsumed,
  onAskInChat,
  onOpenMobileNav,
  sidebarCollapsed,
  onExpandSidebar,
  sessionUnreadCount,
  onOpenHelp,
  onRequireLogin,
  ConnectorsComponent,
}: PluginsWorkspaceViewProps) {
  const ws = useWorkspaceSearchAndTabs<string, "all">({
    initialMineFilter: "all",
    debounceMs: 0,
  });
  const myPluginsView = ws.subView === "mine";
  const [developerMode] = useDeveloperMode();
  const [devAccessExpanded, setDevAccessExpanded] = useState(false);
  const [myPluginsCount, setMyPluginsCount] = useState(0);
  const [aiAssistMode, setAiAssistMode] = useState<PluginAiAssistMode | null>(null);
  const [quickMcpModalOpen, setQuickMcpModalOpen] = useState(false);
  const [developerDrawerOpen, setDeveloperDrawerOpen] = useState(false);
  const [detailOpen, setDetailOpen] = useState(false);
  const [detailHeaderSlot, setDetailHeaderSlot] = useState<HTMLDivElement | null>(null);

  const handleMyPluginsViewChange = useCallback(
    (next: boolean) => {
      if (next) {
        ws.setSubView("mine");
        ws.closeMobileSearch();
      } else {
        ws.backToHome();
      }
    },
    [ws.backToHome, ws.closeMobileSearch, ws.setSubView],
  );

  const handleDetailHeaderSlotRef = useCallback(
    (node: HTMLDivElement | null) => {
      if (node) {
        (node as AuthCarryingElement)[PLUGIN_WORKSPACE_AUTH_KEY] = auth;
      }
      setDetailHeaderSlot(node);
    },
    [auth],
  );

  useEffect(() => {
    if (!detailHeaderSlot) return;
    (detailHeaderSlot as AuthCarryingElement)[PLUGIN_WORKSPACE_AUTH_KEY] = auth;
    return () => {
      delete (detailHeaderSlot as AuthCarryingElement)[PLUGIN_WORKSPACE_AUTH_KEY];
    };
  }, [detailHeaderSlot, auth]);

  const helpFeatureId: ProductFeatureId = PRODUCT_CAPABILITIES.connectors.id;
  const inMyPluginsHeader = Boolean(auth && myPluginsView && !detailOpen);
  const showDevAccess = developerMode || devAccessExpanded;

  const handleBrowsePluginStore = useCallback(() => {
    handleMyPluginsViewChange(false);
    ws.resetFilters();
    requestAnimationFrame(() => {
      document
        .querySelector<HTMLInputElement>('input[aria-label="搜索插件"]')
        ?.focus();
    });
  }, [handleMyPluginsViewChange, ws.resetFilters]);

  const renderAddMenu = (mode: "home" | "mine") => (
    <DropdownMenu
      modal={false}
      onOpenChange={(open) => {
        if (!open) setDevAccessExpanded(false);
      }}
    >
      <DropdownMenuTrigger asChild>
        {mode === "home" ? (
          <Button
            variant="primary"
            size="sm"
            data-testid="plugins-add-menu-trigger"
            className={cn(
              "shrink-0 gap-1.5 rounded-xl px-3",
              detailOpen && "hidden sm:inline-flex",
            )}
          >
            <Plus size={14} strokeWidth={2.1} aria-hidden="true" />
            <span>添加插件</span>
            <ChevronDown size={13} strokeWidth={2} aria-hidden="true" />
          </Button>
        ) : (
          <button
            type="button"
            data-testid="plugins-add-menu-trigger"
            className="inline-flex h-7 items-center gap-1 rounded-full px-2.5 text-body font-medium text-fg transition-colors hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <span>管理</span>
          </button>
        )}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-[17.5rem]">
        <WorkspaceActionMenuItem
          testId="plugins-menu-browse-store"
          icon={Compass}
          title="逛插件商店"
          description="浏览现成插件，一键启用文档、搜索与日历"
          accent
          onSelect={handleBrowsePluginStore}
        />
        <WorkspaceActionMenuItem
          testId="plugins-menu-ai-connect"
          icon={Sparkles}
          title="让 AI 帮你接入"
          description="说一句话，助手自动查找并配置"
          recommended
          accent
          onSelect={() => setAiAssistMode("connect")}
        />
        <WorkspaceActionMenuItem
          testId="plugins-menu-ai-publish"
          icon={Rocket}
          title="AI 帮我发布到社区"
          description="自动生成配置、校验权限并提交"
          accent
          onSelect={() => setAiAssistMode("publish")}
        />
        <DropdownMenuSeparator />
        {!showDevAccess ? (
          <DropdownMenuItem
            data-testid="plugins-menu-developer-toggle"
            className="justify-between py-2 text-caption text-muted"
            onSelect={(e) => {
              e.preventDefault();
              setDevAccessExpanded(true);
            }}
          >
            <span>开发者自定义接入</span>
            <ChevronRight size={13} strokeWidth={1.8} aria-hidden="true" className="text-faint" />
          </DropdownMenuItem>
        ) : (
          <>
            <DropdownMenuLabel className="px-2.5 py-1 text-micro font-medium text-faint">
              开发者自定义接入
            </DropdownMenuLabel>
            <WorkspaceActionMenuItem
              testId="plugins-menu-paste-mcp"
              icon={Link2}
              title="粘贴 MCP 配置"
              description="已有链接或 JSON，快速直连"
              onSelect={() => setQuickMcpModalOpen(true)}
            />
            <WorkspaceActionMenuItem
              testId="plugins-menu-advanced-manage"
              icon={SlidersHorizontal}
              title="导入 OpenAPI 与高级管理"
              description="自定义 MCP、OpenAPI 与发布记录"
              onSelect={() => setDeveloperDrawerOpen(true)}
            />
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );

  return (
    <WorkspacePageShell
      data-testid="plugins-workspace-view"
      data-product-feature={PRODUCT_CAPABILITIES.connectors.id}
      title={detailOpen || inMyPluginsHeader ? undefined : "插件"}
      headerBorder="subtle"
      headerLeft={
        detailOpen ? (
          <div
            ref={handleDetailHeaderSlotRef}
            data-testid="plugin-detail-header-back"
            className="flex min-w-0 flex-1 items-center gap-2"
          />
        ) : inMyPluginsHeader ? (
          <div data-testid="my-plugins-header" className="flex min-w-0 items-center gap-2.5">
            <button
              type="button"
              onClick={() => handleMyPluginsViewChange(false)}
              aria-label="返回全部插件"
              className="oc-skill-circle-btn size-8"
            >
              <ChevronLeft size={17} strokeWidth={2} aria-hidden="true" />
            </button>
            <h1 className="truncate text-title font-semibold tracking-tight text-fg">我的插件</h1>
            {myPluginsCount > 0 && (
              <span
                data-testid="my-plugins-header-count"
                className="inline-flex items-center rounded-full bg-hover px-2 py-0.5 text-caption font-medium tabular-nums text-muted"
              >
                {myPluginsCount}
              </span>
            )}
          </div>
        ) : undefined
      }
      onOpenMobileNav={onOpenMobileNav}
      sidebarCollapsed={sidebarCollapsed}
      onExpandSidebar={onExpandSidebar}
      sessionUnreadCount={sessionUnreadCount}
      maxWidth="wide"
      headerContentClassName="py-0 sm:py-0 min-h-12 sm:min-h-[52px]"
      contentClassName="gap-4"
      headerRight={
        inMyPluginsHeader ? (
          <div className="flex items-center gap-2">
            <WorkspaceSearchBox
              value={ws.search}
              onChange={ws.setSearch}
              placeholder="搜索我的插件"
              ariaLabel="搜索我的插件"
            />
            <div className="oc-skill-pill-bar">
              {renderAddMenu("mine")}
              <WorkspaceMobileSearchToggle
                open={ws.mobileSearchOpen}
                onToggle={ws.toggleMobileSearch}
              />
            </div>
          </div>
        ) : (
          <>
            {auth && (
              <WorkspaceSearchBox
                value={ws.search}
                onChange={ws.setSearch}
                placeholder="搜索插件"
                ariaLabel="搜索插件"
              />
            )}

            {auth && renderAddMenu("home")}

            {onOpenHelp && (
              <Tooltip content="怎么用" side="bottom">
                <IconButton
                  size="sm"
                  shape="square"
                  aria-label="怎么用"
                  onClick={() => onOpenHelp(helpFeatureId)}
                  className="size-8 shrink-0 rounded-lg text-muted hover:bg-hover hover:text-fg"
                >
                  <CircleHelp size={16} strokeWidth={1.65} aria-hidden="true" />
                </IconButton>
              </Tooltip>
            )}
          </>
        )
      }
    >
      {/* 移动端 <640px 独立全宽胶囊搜索框：首页常驻；「我的插件」按需点击 🔍 展开；详情态隐藏 */}
      {auth && !detailOpen && !myPluginsView && (
        <WorkspaceSearchBox
          variant="mobile"
          value={ws.search}
          onChange={ws.setSearch}
          placeholder="搜索插件"
          ariaLabel="移动端搜索插件"
          clearAriaLabel="清空移动端搜索"
        />
      )}
      {inMyPluginsHeader && ws.mobileSearchOpen && (
        <WorkspaceSearchBox
          variant="mobile"
          inputRef={ws.mobileSearchInputRef}
          value={ws.search}
          onChange={ws.setSearch}
          placeholder="搜索我的插件"
          ariaLabel="移动端搜索我的插件"
          clearAriaLabel="清空移动端搜索"
        />
      )}

      {auth && !detailOpen && !myPluginsView && !autoAuthorizePluginSlug && (
        <CodexNativeEntry
          auth={auth}
          onPlatformSearch={ws.setSearch}
          onManageMcp={() => setDeveloperDrawerOpen(true)}
        />
      )}

      {!auth ? (
        <div className="mx-auto mt-6 w-full max-w-md rounded-2xl border border-border bg-surface p-2">
          <EmptyState
            icon={Plug}
            title="登录后即可探索和连接插件"
            hint="一键启用文档、搜索、科研与地图等成熟插件，让助手直接在对话中帮你办实事。"
            action={
              onRequireLogin ? (
                <Button variant="primary" size="sm" onClick={onRequireLogin}>
                  去登录
                </Button>
              ) : undefined
            }
          />
        </div>
      ) : ConnectorsComponent ? (
        <HeaderSlotProvider value={detailOpen ? detailHeaderSlot : null}>
          <ConnectorsComponent
            auth={auth}
            layout="workspace"
            externalSearch={ws.search}
            onExternalSearchChange={ws.setSearch}
            connectedOnly={myPluginsView}
            onConnectedOnlyChange={handleMyPluginsViewChange}
            hideMyPluginsHeader={true}
            onMyPluginsCountChange={setMyPluginsCount}
            onResetExternalFilters={ws.backToHome}
            autoAuthorizePluginSlug={autoAuthorizePluginSlug}
            onAutoAuthorizeConsumed={onAutoAuthorizeConsumed}
            onAskInChat={onAskInChat}
            aiAssistMode={aiAssistMode}
            onAiAssistModeChange={setAiAssistMode}
            quickMcpModalOpen={quickMcpModalOpen}
            onQuickMcpModalOpenChange={setQuickMcpModalOpen}
            developerDrawerOpen={developerDrawerOpen}
            onDeveloperDrawerOpenChange={setDeveloperDrawerOpen}
            onDetailOpenChange={setDetailOpen}
          />
        </HeaderSlotProvider>
      ) : null}
    </WorkspacePageShell>
  );
}
