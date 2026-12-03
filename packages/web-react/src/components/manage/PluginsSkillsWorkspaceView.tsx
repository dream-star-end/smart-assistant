import {
  ChevronDown,
  CircleHelp,
  FilePlus2,
  LogIn,
  MessageSquarePlus,
  Plug,
  Search,
  Store,
  X,
} from "lucide-react";
import { type ComponentProps, type ComponentType, useEffect, useState } from "react";
import { CHAT_CREATE_TEMPLATES } from "../../lib/chatCreateTemplates";
import { PRODUCT_CAPABILITIES, type ProductFeatureId } from "../../lib/productCapabilities";
import type { AuthSession } from "../../lib/types";
import { cn } from "../../lib/utils";
import type { ConnectorsTab as ConnectorsTabComponent } from "../settings/ConnectorsTab";
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  EmptyState,
  IconButton,
  Tooltip,
} from "../ui";
import { WorkspaceShellHeader } from "../ui/WorkspaceShellHeader";
import { SkillsPanel } from "./SkillsPanel";

export type PluginsSkillsTab = "plugins" | "skills";

export interface PluginsSkillsWorkspaceViewProps {
  auth: AuthSession | null;
  initialTab?: PluginsSkillsTab;
  autoAuthorizePluginSlug?: string | null;
  onAutoAuthorizeConsumed?: () => void;
  onOpenMobileNav?: () => void;
  sidebarCollapsed?: boolean;
  onExpandSidebar?: () => void;
  sessionUnreadCount?: number;
  onOpenMarketplace?: (kind: "skill" | "connector") => void;
  onAskInChat?: (text: string) => void;
  onOpenHelp?: (featureId: ProductFeatureId) => void;
  onRequireLogin?: () => void;
  /** 由 F5 组合层（appLazyViews）注入，避免 web-domain-manage 直接依赖 web-domain-settings。 */
  ConnectorsComponent?: ComponentType<ComponentProps<typeof ConnectorsTabComponent>>;
}

const TAB_ITEMS: ReadonlyArray<{ id: PluginsSkillsTab; label: string }> = [
  { id: "plugins", label: "插件" },
  { id: "skills", label: "技能" },
];

/**
 * 「插件与技能」全屏工作区（对标 Manus 2.0 `04-plugins-skills.png` & `04b-skills-list.png`）：
 * - 顶部极简底线分段 Tab（「插件」|「技能」）+ 精致搜索框 + 次筛选钮（「已连接」/「我的技能」）+ 深色主钮「新建 ▾」+ 克制帮助钮；
 * - 插件态复用真实 `ConnectorsTab`（layout="workspace"）：精选横条 + 动态分类筛选 + 2 列横向精致卡 + 完整 OAuth/扫码/密钥/知识星球闭环；
 * - 技能态复用真实 `SkillsPanel`（layout="workspace"）：动态分类筛选 + 紧凑项目范围 + 3 列实体书册封面网格 + Manus 风格详情/文件树弹窗。
 */
export function PluginsSkillsWorkspaceView({
  auth,
  initialTab = "plugins",
  autoAuthorizePluginSlug,
  onAutoAuthorizeConsumed,
  onOpenMobileNav,
  sidebarCollapsed,
  onExpandSidebar,
  sessionUnreadCount,
  onOpenMarketplace,
  onAskInChat,
  onOpenHelp,
  onRequireLogin,
  ConnectorsComponent,
}: PluginsSkillsWorkspaceViewProps) {
  const [activeTab, setActiveTab] = useState<PluginsSkillsTab>(initialTab);
  const [search, setSearch] = useState("");
  const [pluginsConnectedOnly, setPluginsConnectedOnly] = useState(false);
  const [skillsMineOnly, setSkillsMineOnly] = useState(false);
  const [skillCreateModalOpen, setSkillCreateModalOpen] = useState(false);

  // 支持外部深链/路由切换时同步当前 Tab
  useEffect(() => {
    setActiveTab(initialTab);
  }, [initialTab]);

  // 市场安装后自动授权某个插件时确保落在插件 Tab
  useEffect(() => {
    if (autoAuthorizePluginSlug) {
      setActiveTab("plugins");
    }
  }, [autoAuthorizePluginSlug]);

  const isPlugins = activeTab === "plugins";
  const helpFeatureId: ProductFeatureId = isPlugins
    ? PRODUCT_CAPABILITIES.connectors.id
    : PRODUCT_CAPABILITIES.skills.id;

  const hasPluginCreateItems = Boolean(onAskInChat || onOpenMarketplace);
  const hasSkillCreateItems = Boolean(auth || onAskInChat || onOpenMarketplace);
  const showCreateMenu = Boolean(auth) && (isPlugins ? hasPluginCreateItems : hasSkillCreateItems);

  const handleTabChange = (next: PluginsSkillsTab) => {
    if (next === activeTab) return;
    setActiveTab(next);
    setSearch("");
  };

  return (
    <div
      data-testid="plugins-skills-workspace"
      data-product-feature={helpFeatureId}
      className="flex min-h-0 flex-1 flex-col bg-bg"
    >
      <WorkspaceShellHeader
        onOpenMobileNav={onOpenMobileNav}
        sidebarCollapsed={sidebarCollapsed}
        onExpandSidebar={onExpandSidebar}
        sessionUnreadCount={sessionUnreadCount}
        contentClassName="gap-x-3 py-0 sm:py-0 min-h-12 sm:min-h-[52px]"
      >
        {/* 左侧：极简底线分段 Tab（选中态 2px 粗黑底线，无杂乱大色块） */}
        <div
          role="tablist"
          aria-label="插件与技能切换"
          className="flex h-12 shrink-0 items-stretch gap-5 sm:h-[52px]"
        >
          {TAB_ITEMS.map((item) => {
            const selected = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                role="tab"
                id={`ps-tab-${item.id}`}
                aria-selected={selected}
                aria-controls={selected ? `ps-panel-${item.id}` : undefined}
                data-active={selected ? "true" : undefined}
                onClick={() => handleTabChange(item.id)}
                className={cn(
                  "relative inline-flex items-center px-0.5 text-title outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11",
                  selected
                    ? "font-semibold text-fg"
                    : "font-medium text-muted hover:text-fg",
                )}
              >
                <span>{item.label}</span>
                <span
                  aria-hidden="true"
                  className={cn(
                    "pointer-events-none absolute inset-x-0 bottom-0 h-[2px] rounded-full transition-opacity duration-150",
                    selected ? "bg-fg opacity-100" : "bg-transparent opacity-0",
                  )}
                />
              </button>
            );
          })}
        </div>

        {/* 右侧工具条：搜索框（sm+ 展示，移动端下沉到内容顶行）+ 次筛选钮 + 深色「新建 ▾」+ 帮助 */}
        <div className="ml-auto flex min-w-0 items-center gap-2">
          {auth && (
            <div className="relative hidden w-48 sm:block md:w-60">
              <Search
                size={14}
                strokeWidth={1.75}
                aria-hidden="true"
                className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-faint"
              />
              <input
                type="search"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder={isPlugins ? "搜索插件" : "搜索技能"}
                aria-label={isPlugins ? "搜索插件" : "搜索技能"}
                className="h-8 w-full rounded-lg border border-border bg-surface pl-8 pr-7 text-body text-fg outline-none transition-colors placeholder:text-faint hover:border-border-strong focus:border-border-strong focus-visible:ring-2 focus-visible:ring-ring"
              />
              {search && (
                <button
                  type="button"
                  aria-label="清空搜索"
                  onClick={() => setSearch("")}
                  className="absolute right-1.5 top-1/2 flex size-5 -translate-y-1/2 items-center justify-center rounded text-faint hover:bg-hover hover:text-fg"
                >
                  <X size={12} aria-hidden="true" />
                </button>
              )}
            </div>
          )}

          {auth && (
            <button
              type="button"
              aria-pressed={isPlugins ? pluginsConnectedOnly : skillsMineOnly}
              onClick={() =>
                isPlugins
                  ? setPluginsConnectedOnly((v) => !v)
                  : setSkillsMineOnly((v) => !v)
              }
              className={cn(
                "oc-btn-tactile inline-flex h-8 shrink-0 items-center rounded-lg border px-2.5 text-body font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11",
                (isPlugins ? pluginsConnectedOnly : skillsMineOnly)
                  ? "border-fg/35 bg-sidebar-active text-fg"
                  : "border-border bg-surface text-fg hover:border-border-strong hover:bg-hover",
              )}
            >
              {isPlugins ? "管理" : "我的技能"}
            </button>
          )}

          {showCreateMenu && (
            <DropdownMenu modal={false}>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  data-testid="ps-create-trigger"
                  className="oc-btn-tactile inline-flex h-8 shrink-0 items-center gap-1 rounded-lg bg-primary px-3 text-body font-medium text-primary-fg shadow-xs outline-none transition-opacity hover:opacity-90 focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
                >
                  <span>新建</span>
                  <ChevronDown size={13} strokeWidth={2} aria-hidden="true" />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="min-w-[13rem]">
                {isPlugins ? (
                  <>
                    {onAskInChat && (
                      <DropdownMenuItem
                        onSelect={() => onAskInChat(CHAT_CREATE_TEMPLATES.connector)}
                      >
                        <MessageSquarePlus size={14} aria-hidden="true" />
                        <span>添加自定义 MCP / 连接器</span>
                      </DropdownMenuItem>
                    )}
                    {onOpenMarketplace && (
                      <DropdownMenuItem onSelect={() => onOpenMarketplace("connector")}>
                        <Store size={14} aria-hidden="true" />
                        <span>去能力市场安装插件</span>
                      </DropdownMenuItem>
                    )}
                  </>
                ) : (
                  <>
                    {onAskInChat && (
                      <DropdownMenuItem
                        onSelect={() => onAskInChat(CHAT_CREATE_TEMPLATES.skill)}
                      >
                        <MessageSquarePlus size={14} aria-hidden="true" />
                        <span>对话引导创建</span>
                      </DropdownMenuItem>
                    )}
                    <DropdownMenuItem onSelect={() => setSkillCreateModalOpen(true)}>
                      <FilePlus2 size={14} aria-hidden="true" />
                      <span>从零新建</span>
                    </DropdownMenuItem>
                    {onOpenMarketplace && (
                      <DropdownMenuItem onSelect={() => onOpenMarketplace("skill")}>
                        <Store size={14} aria-hidden="true" />
                        <span>去能力市场发现</span>
                      </DropdownMenuItem>
                    )}
                  </>
                )}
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
        </div>
      </WorkspaceShellHeader>

      <div
        role="tabpanel"
        id={`ps-panel-${activeTab}`}
        aria-labelledby={`ps-tab-${activeTab}`}
        className="min-h-0 flex-1 overflow-y-auto"
      >
        <div className="mx-auto flex w-full max-w-[1080px] flex-col gap-4 px-4 py-5 sm:px-6 sm:py-6">
          {/* 移动端 <640px 独立全宽搜索框（确保 375px 无横向溢出且字号 text-base 防 iOS 缩放） */}
          {auth && (
            <div className="relative sm:hidden">
              <Search
                size={15}
                strokeWidth={1.75}
                aria-hidden="true"
                className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-faint"
              />
              <input
                type="search"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder={isPlugins ? "搜索插件" : "搜索技能"}
                aria-label={isPlugins ? "移动端搜索插件" : "移动端搜索技能"}
                className="h-11 w-full rounded-xl border border-border bg-surface pl-9 pr-9 text-base text-fg outline-none transition-colors placeholder:text-faint focus:border-border-strong focus-visible:ring-2 focus-visible:ring-ring"
              />
              {search && (
                <button
                  type="button"
                  aria-label="清空移动端搜索"
                  onClick={() => setSearch("")}
                  className="absolute right-2 top-1/2 flex size-8 -translate-y-1/2 items-center justify-center rounded-lg text-faint hover:bg-hover hover:text-fg"
                >
                  <X size={14} aria-hidden="true" />
                </button>
              )}
            </div>
          )}

          {!auth ? (
            <div className="mx-auto mt-6 w-full max-w-md rounded-2xl border border-border bg-surface p-2">
              <EmptyState
                icon={isPlugins ? Plug : LogIn}
                title="登录后即可管理插件与技能"
                hint="绑定外部应用账号、查看技能目录与评测优化都需要登录后才能访问。"
                action={
                  onRequireLogin ? (
                    <Button variant="primary" onClick={onRequireLogin}>
                      去登录
                    </Button>
                  ) : undefined
                }
              />
            </div>
          ) : isPlugins ? (
            ConnectorsComponent ? (
              <ConnectorsComponent
                auth={auth}
                layout="workspace"
                externalSearch={search}
                onExternalSearchChange={setSearch}
                connectedOnly={pluginsConnectedOnly}
                onResetExternalFilters={() => setPluginsConnectedOnly(false)}
                autoAuthorizePluginSlug={autoAuthorizePluginSlug}
                onAutoAuthorizeConsumed={onAutoAuthorizeConsumed}
                onOpenMarketplace={
                  onOpenMarketplace ? () => onOpenMarketplace("connector") : undefined
                }
                onAskInChat={onAskInChat}
              />
            ) : null
          ) : (
            <SkillsPanel
              auth={auth}
              layout="workspace"
              externalSearch={search}
              onExternalSearchChange={setSearch}
              sourceFilter={skillsMineOnly ? "mine" : "all"}
              onResetExternalFilters={() => setSkillsMineOnly(false)}
              createModalOpen={skillCreateModalOpen}
              onCreateModalOpenChange={setSkillCreateModalOpen}
              onOpenMarketplace={
                onOpenMarketplace ? () => onOpenMarketplace("skill") : undefined
              }
              onAskInChat={onAskInChat}
            />
          )}
        </div>
      </div>
    </div>
  );
}
