import {
  ChevronDown,
  CircleHelp,
  Link2,
  Plug,
  Plus,
  Rocket,
  Search,
  SlidersHorizontal,
  Sparkles,
  X,
} from "lucide-react";
import {
  type ComponentProps,
  type ComponentType,
  useCallback,
  useEffect,
  useState,
} from "react";
import type { PluginAiAssistMode } from "../../lib/chatCreateTemplates";
import { PRODUCT_CAPABILITIES, type ProductFeatureId } from "../../lib/productCapabilities";
import type { AuthSession } from "../../lib/types";
import { cn } from "../../lib/utils";
import type { ConnectorsTab as ConnectorsTabComponent } from "../settings/ConnectorsTab";
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  EmptyState,
  HeaderSlotProvider,
  IconButton,
  Tooltip,
  WorkspacePageShell,
} from "../ui";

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
  const [search, setSearch] = useState("");
  const [myPluginsView, setMyPluginsView] = useState(false);
  const [aiAssistMode, setAiAssistMode] = useState<PluginAiAssistMode | null>(null);
  const [quickMcpModalOpen, setQuickMcpModalOpen] = useState(false);
  const [developerDrawerOpen, setDeveloperDrawerOpen] = useState(false);
  const [detailOpen, setDetailOpen] = useState(false);
  const [detailHeaderSlot, setDetailHeaderSlot] = useState<HTMLDivElement | null>(null);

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

  return (
    <WorkspacePageShell
      data-testid="plugins-workspace-view"
      data-product-feature={helpFeatureId}
      title={detailOpen ? undefined : "插件"}
      headerLeft={
        detailOpen ? (
          <div
            ref={handleDetailHeaderSlotRef}
            data-testid="plugin-detail-header-back"
            className="flex min-w-0 flex-1 items-center gap-2"
          />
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
        <>
          {auth && (
            <div className="relative hidden w-48 sm:block md:w-60">
              <Search
                size={14}
                strokeWidth={1.75}
                aria-hidden="true"
                className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-faint"
              />
              <input
                type="search"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="搜索插件"
                aria-label="搜索插件"
                className="h-8 w-full rounded-full border border-border bg-surface pl-8 pr-7 text-body text-fg outline-none transition-colors placeholder:text-faint hover:border-border-strong focus:border-border-strong focus-visible:ring-2 focus-visible:ring-ring"
              />
              {search && (
                <button
                  type="button"
                  aria-label="清空搜索"
                  onClick={() => setSearch("")}
                  className="absolute right-2 top-1/2 flex size-5 -translate-y-1/2 items-center justify-center rounded-full text-faint hover:bg-hover hover:text-fg"
                >
                  <X size={12} aria-hidden="true" />
                </button>
              )}
            </div>
          )}

          {auth && (
            <DropdownMenu modal={false}>
              <DropdownMenuTrigger asChild>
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
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-[17rem]">
                <DropdownMenuItem
                  data-testid="plugins-menu-ai-connect"
                  className="items-start py-2.5"
                  onSelect={() => setAiAssistMode("connect")}
                >
                  <Sparkles
                    size={15}
                    strokeWidth={1.85}
                    aria-hidden="true"
                    className="mt-0.5 text-accent"
                  />
                  <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span className="flex items-center gap-1.5 font-medium text-fg">
                      <span>AI 帮我接入插件</span>
                      <span className="rounded-md bg-accent/12 px-1.5 py-0.5 text-micro font-semibold text-accent">
                        推荐
                      </span>
                    </span>
                    <span className="text-caption font-normal text-muted">
                      说一句话，助手自动查找并配置
                    </span>
                  </span>
                </DropdownMenuItem>

                <DropdownMenuItem
                  data-testid="plugins-menu-ai-publish"
                  className="items-start py-2.5"
                  onSelect={() => setAiAssistMode("publish")}
                >
                  <Rocket
                    size={15}
                    strokeWidth={1.85}
                    aria-hidden="true"
                    className="mt-0.5 text-accent"
                  />
                  <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span className="font-medium text-fg">AI 帮我发布到社区</span>
                    <span className="text-caption font-normal text-muted">
                      自动生成配置、校验权限并提交
                    </span>
                  </span>
                </DropdownMenuItem>

                <DropdownMenuSeparator />

                <DropdownMenuItem
                  data-testid="plugins-menu-paste-mcp"
                  className="items-start py-2"
                  onSelect={() => setQuickMcpModalOpen(true)}
                >
                  <Link2 size={15} strokeWidth={1.8} aria-hidden="true" className="mt-0.5" />
                  <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span className="font-medium text-fg">粘贴 MCP 地址或配置</span>
                    <span className="text-caption font-normal text-muted">
                      已有链接或 JSON，10 秒直连
                    </span>
                  </span>
                </DropdownMenuItem>

                <DropdownMenuItem
                  data-testid="plugins-menu-advanced-manage"
                  className="items-start py-2"
                  onSelect={() => setDeveloperDrawerOpen(true)}
                >
                  <SlidersHorizontal
                    size={15}
                    strokeWidth={1.8}
                    aria-hidden="true"
                    className="mt-0.5"
                  />
                  <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span className="font-medium text-fg">高级管理与发布记录</span>
                    <span className="text-caption font-normal text-muted">
                      自定义 MCP、OpenAPI 与审核状态
                    </span>
                  </span>
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          )}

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
      }
    >
      {/* 移动端 <640px 独立全宽胶囊搜索框（详情态隐藏避免双吸顶+僵尸搜索框，字号 text-base 防 iOS 缩放） */}
      {auth && !detailOpen && (
        <div className="relative sm:hidden">
          <Search
            size={15}
            strokeWidth={1.75}
            aria-hidden="true"
            className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 text-faint"
          />
          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="搜索插件"
            aria-label="移动端搜索插件"
            className="h-11 w-full rounded-full border border-border bg-surface pl-10 pr-10 text-base text-fg outline-none transition-colors placeholder:text-faint focus:border-border-strong focus-visible:ring-2 focus-visible:ring-ring"
          />
          {search && (
            <button
              type="button"
              aria-label="清空移动端搜索"
              onClick={() => setSearch("")}
              className="absolute right-2 top-1/2 flex size-8 -translate-y-1/2 items-center justify-center rounded-full text-faint hover:bg-hover hover:text-fg"
            >
              <X size={14} aria-hidden="true" />
            </button>
          )}
        </div>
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
            externalSearch={search}
            onExternalSearchChange={setSearch}
            connectedOnly={myPluginsView}
            onConnectedOnlyChange={setMyPluginsView}
            onResetExternalFilters={() => {
              setSearch("");
              setMyPluginsView(false);
            }}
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
