import type { PluginAiAssistMode } from "../../../lib/chatCreateTemplates";
import type {
  RuntimePluginAccount,
  RuntimePluginCatalogEntry,
} from "../../../lib/connectors";
import type { UnifiedProvider } from "../../../lib/pluginDirectory";
import type { RemoteMcpServerView } from "../../../lib/remoteMcpApi";
import type { RemoteMcpPreset } from "../../../lib/remoteMcpPresets";
import type { AuthSession } from "../../../lib/types";
import type { UnifiedConnection } from "../plugins/shared";

export const CUSTOM_REMOTE_KEY_PREFIX = "rmcp:";

export function isInstantInstallPreset(preset: RemoteMcpPreset): boolean {
  return (
    preset.authMode === "none" &&
    !preset.requiresCustomUrl &&
    Boolean(preset.defaultUrl?.trim())
  );
}

export interface ConnectorsTabProps {
  auth: AuthSession;
  /** panel / settings = 设置中心抽屉紧凑列表态；workspace = 消费级插件商店全屏态 */
  layout?: "panel" | "workspace" | "settings";
  onOpenMarketplace?: () => void;
  autoAuthorizePluginSlug?: string | null;
  onAutoAuthorizeConsumed?: () => void;
  /** 在新对话里预填一句话（商店详情页「试试这样问我」/ AI 帮我接入或发布 / 本机插件「在对话中登录」）。 */
  onAskInChat?: (text: string) => void;
  /** workspace 态受控搜索词（由顶栏搜索框驱动） */
  externalSearch?: string;
  onExternalSearchChange?: (q: string) => void;
  /** workspace 态仅查看「我的插件」二级视图 */
  connectedOnly?: boolean;
  onConnectedOnlyChange?: (next: boolean) => void;
  /** 由外层 PluginsWorkspaceView 接管单层二级顶栏时隐藏内层重复顶栏 */
  hideMyPluginsHeader?: boolean;
  /** 向外层顶栏同步「我的插件」实时计数 */
  onMyPluginsCountChange?: (count: number) => void;
  onResetExternalFilters?: () => void;
  /** 外部受控打开「AI 帮我接入 / 发布」轻弹窗 */
  aiAssistMode?: PluginAiAssistMode | null;
  onAiAssistModeChange?: (mode: PluginAiAssistMode | null) => void;
  /** 外部受控直接打开精简版「粘贴 MCP 地址或配置」弹窗 */
  quickMcpModalOpen?: boolean;
  onQuickMcpModalOpenChange?: (open: boolean) => void;
  /** 外部受控打开「高级管理」抽屉 */
  developerDrawerOpen?: boolean;
  onDeveloperDrawerOpenChange?: (open: boolean) => void;
  remoteMcpCreateOpen?: boolean;
  onRemoteMcpCreateOpenChange?: (open: boolean) => void;
  openApiImportOpen?: boolean;
  onOpenApiImportOpenChange?: (open: boolean) => void;
  onDetailOpenChange?: (open: boolean) => void;
}

export interface PluginCatalogCard {
  kind: "plugin";
  key: string;
  plugin: RuntimePluginCatalogEntry;
  accounts: RuntimePluginAccount[];
  connected: boolean;
  broken: number;
}

export interface ProviderCatalogCard {
  kind: "provider";
  key: string;
  u: UnifiedProvider;
  connections: UnifiedConnection[];
  connected: boolean;
  broken: number;
  errorCount: number;
  tokenWarnings: number;
}

export type CatalogCard = PluginCatalogCard | ProviderCatalogCard;

export interface PendingAuthAfterInstall {
  slug: string;
  label: string;
  afterReloadSeq: number;
  skipAuthModal: boolean;
}

export interface PresetConnectTarget {
  preset: RemoteMcpPreset;
  editingServer: RemoteMcpServerView | null;
}
