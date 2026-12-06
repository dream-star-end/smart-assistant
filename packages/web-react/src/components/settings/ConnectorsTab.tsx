import {
  ChevronRight,
  ExternalLink,
  Plug,
  RefreshCw,
  SlidersHorizontal,
  Store,
  Trash2,
} from "lucide-react";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { notifyActivePluginsChanged } from "../../hooks/useActivePluginsList";
import { api } from "../../lib/api";
import type { PluginAiAssistMode } from "../../lib/chatCreateTemplates";
import {
  type ConnectorProvider,
  type ConnectorsResponse,
  type DeclarativeCatalogEntry,
  type DeclarativeConnection,
  type DeclarativeManagementConnector,
  type LocalPlugin,
  type RuntimePluginAccount,
  type RuntimePluginCatalogEntry,
  connectionHasTokenWarning,
  connectorCapabilityLabel,
  connectorErrorText,
  declarativeCapabilityLabel,
  disabledPluginsOf,
  enabledPluginsOf,
  isOauthAuthMode,
  isPublicAuthMode,
  resolveConnectionTokenStatus,
} from "../../lib/connectors";
import { declarativeConnectorsApi } from "../../lib/connectorsDeclarativeApi";
import { managedPluginProvider } from "../../lib/managedPluginProviders";
import {
  type UnifiedProvider,
  buildPluginDirectory,
  pluginAccountState,
  unifyProviders,
} from "../../lib/pluginDirectory";
import { loadPluginManagement } from "../../lib/pluginManagementLoader";
import {
  type PluginStoreSectionId,
  getConsumerStorePresets,
  getPluginStoreMeta,
} from "../../lib/pluginStoreCatalog";
import { type RemoteMcpServerView, remoteMcpApi } from "../../lib/remoteMcpApi";
import { type RemoteMcpPreset, findMatchingServerForPreset } from "../../lib/remoteMcpPresets";
import type { AuthSession, MarketplaceCard, MarketplaceMyPublish } from "../../lib/types";
import { CommunityPublishModal, useScopedPublishes } from "../publish";
import {
  Alert,
  Button,
  EmptyState,
  ListSkeleton,
  PanelHeader,
  StatusDot,
  useConfirm,
  useToast,
} from "../ui";
import { AiPluginAssistModal } from "./plugins/AiPluginAssistModal";
import { BindDialog, DeclarativeBindDialog } from "./plugins/BindDialogs";
import { LiteratureSetupDialog } from "./plugins/LiteratureSetupDialog";
import { ManagedBrowserSetupDialog } from "./plugins/ManagedBrowserSetupDialog";
import { PluginDeveloperDrawer } from "./plugins/PluginDeveloperDrawer";
import {
  DisabledNote,
  LocalPluginDetail,
  PluginDetailBar,
  PluginRow,
  type PluginRowModel,
} from "./plugins/PluginList";
import { PluginStoreDetail } from "./plugins/PluginStoreDetail";
import { PluginStoreHome, type StoreHomeItem } from "./plugins/PluginStoreHome";
import { ProviderCard } from "./plugins/ProviderCard";
import { RemoteMcpModal } from "./plugins/RemoteMcpModal";
import { RuntimePluginCard } from "./plugins/RuntimePluginCard";
import { SimplePresetConnectModal } from "./plugins/SimplePresetConnectModal";
import { type CardNotice, type UnifiedConnection, errText } from "./plugins/shared";

const CUSTOM_REMOTE_KEY_PREFIX = "rmcp:";

function isInstantInstallPreset(preset: RemoteMcpPreset): boolean {
  return (
    preset.authMode === "none" &&
    !preset.requiresCustomUrl &&
    Boolean(preset.defaultUrl?.trim())
  );
}

/** Plugin settings consume one loader; adapters remain responsible for credential-specific setup. */
export function ConnectorsTab({
  auth,
  layout = "panel",
  onOpenMarketplace,
  autoAuthorizePluginSlug,
  onAutoAuthorizeConsumed,
  onAskInChat,
  externalSearch,
  onExternalSearchChange,
  connectedOnly = false,
  onConnectedOnlyChange,
  hideMyPluginsHeader = false,
  onMyPluginsCountChange,
  onResetExternalFilters,
  aiAssistMode,
  onAiAssistModeChange,
  quickMcpModalOpen,
  onQuickMcpModalOpenChange,
  developerDrawerOpen,
  onDeveloperDrawerOpenChange,
  remoteMcpCreateOpen,
  onRemoteMcpCreateOpenChange,
  openApiImportOpen,
  onOpenApiImportOpenChange,
  onDetailOpenChange,
}: {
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
}) {
  const isWorkspace = layout === "workspace";
  const [storeSection, setStoreSection] = useState<PluginStoreSectionId | "all">("all");
  const [internalAiAssistMode, setInternalAiAssistMode] = useState<PluginAiAssistMode | null>(null);
  const [internalQuickMcpOpen, setInternalQuickMcpOpen] = useState(false);
  const [quickEditingRemoteServer, setQuickEditingRemoteServer] =
    useState<RemoteMcpServerView | null>(null);
  const [internalDevDrawerOpen, setInternalDevDrawerOpen] = useState(false);
  const [internalOpenApiOpen, setInternalOpenApiOpen] = useState(false);
  const [publishModalOpen, setPublishModalOpen] = useState(false);
  const [revisionTarget, setRevisionTarget] = useState<MarketplaceMyPublish | null>(null);
  const publishes = useScopedPublishes(auth, "connector");
  const [editingRemoteServerId, setEditingRemoteServerId] = useState<string | null>(null);
  const [remoteMcpServers, setRemoteMcpServers] = useState<RemoteMcpServerView[]>([]);
  const [remoteServersLoaded, setRemoteServersLoaded] = useState(false);
  const [marketConnectors, setMarketConnectors] = useState<MarketplaceCard[]>([]);
  const [marketConnectorsLoaded, setMarketConnectorsLoaded] = useState(
    () => !isWorkspace || typeof api.searchMarketplace !== "function",
  );
  const [installingMarketSlug, setInstallingMarketSlug] = useState<string | null>(null);
  const [installingPresetSlug, setInstallingPresetSlug] = useState<string | null>(null);
  const [pendingAuthAfterInstall, setPendingAuthAfterInstall] = useState<{
    slug: string;
    label: string;
    afterReloadSeq: number;
    skipAuthModal: boolean;
  } | null>(null);
  const reloadSeqRef = useRef(0);
  const [completedReloadSeq, setCompletedReloadSeq] = useState(0);
  const [presetConnectTarget, setPresetConnectTarget] = useState<{
    preset: RemoteMcpPreset;
    editingServer: RemoteMcpServerView | null;
  } | null>(null);
  const [probingRemoteId, setProbingRemoteId] = useState<string | null>(null);
  const [probingDeclId, setProbingDeclId] = useState<string | null>(null);
  const [togglingRemoteId, setTogglingRemoteId] = useState<string | null>(null);
  const [data, setData] = useState<ConnectorsResponse | null>(null);
  const [declConnections, setDeclConnections] = useState<DeclarativeConnection[]>([]);
  const [management, setManagement] = useState<DeclarativeManagementConnector[]>([]);
  const [runtimeCatalog, setRuntimeCatalog] = useState<RuntimePluginCatalogEntry[]>([]);
  const [runtimeAccounts, setRuntimeAccounts] = useState<RuntimePluginAccount[]>([]);
  const [loading, setLoading] = useState(true);
  /** 顶部 Alert 只承载「整表读不到」这一类全局态；其余反馈就地渲染在卡片内。 */
  const [err, setErr] = useState<string | null>(null);
  /** 增量目录（声明式 / 运行时 Plugin）降级为空 —— 列表不完整这件事必须对用户可见（M-20）。 */
  const [degraded, setDegraded] = useState(false);
  const [preferencesKnown, setPreferencesKnown] = useState(false);
  const [cardNotice, setCardNotice] = useState<CardNotice | null>(null);
  /** 打开 v1 绑定弹层的 provider（github 不走弹层，直接跳 OAuth）。 */
  const [bindFor, setBindFor] = useState<ConnectorProvider | null>(null);
  /** 打开声明式绑定弹层的 catalog 条目。 */
  const [bindDeclFor, setBindDeclFor] = useState<DeclarativeCatalogEntry | null>(null);
  const [setupRuntimeFor, setSetupRuntimeFor] = useState<RuntimePluginCatalogEntry | null>(null);
  const [setupRuntimeAccountId, setSetupRuntimeAccountId] = useState<string | null>(null);
  /** 本机插件（随平台基线下发，如同花顺行情）。读失败降级为空，不影响其余插件。 */
  const [localPlugins, setLocalPlugins] = useState<LocalPlugin[]>([]);
  /** 已停用的插件（偏好 disabled_plugins）；开关乐观更新，失败回滚。 */
  const [storedDisabled, setStoredDisabled] = useState<ReadonlySet<string>>(new Set());
  /** 用户打开过的默认关闭插件（偏好 enabled_plugins，OCV5-388）。 */
  const [optedIn, setOptedIn] = useState<ReadonlySet<string>>(new Set());
  /** 显示用：偏好里停用的 + 默认关闭且没打开过的。默认关闭不写进 disabled_plugins。 */
  const disabled = useMemo(() => {
    const out = new Set(storedDisabled);
    for (const p of localPlugins) {
      if (p.defaultEnabled === false && !optedIn.has(p.name)) out.add(p.name);
    }
    return out;
  }, [storedDisabled, optedIn, localPlugins]);
  const [toggling, setToggling] = useState<string | null>(null);
  /** 当前打开的插件详情（null = 一级列表）。OCV5-383：一级只留启用开关，设置都在详情里。 */
  const [selected, setSelected] = useState<string | null>(null);
  const [confirm, confirmEl] = useConfirm();
  const toast = useToast();
  const noticeFor = useCallback(
    (slug: string) => (cardNotice?.slug === slug ? cardNotice : null),
    [cardNotice],
  );
  const dismissNotice = useCallback(() => setCardNotice(null), []);

  const reload = useCallback(() => {
    let alive = true;
    const seq = ++reloadSeqRef.current;
    setErr(null);
    setDegraded(false);
    setPreferencesKnown(false);
    loadPluginManagement(api, auth)
      .then((result) => {
        if (!alive || seq !== reloadSeqRef.current) return;
        setLocalPlugins(result.local);
        setStoredDisabled(new Set(disabledPluginsOf(result.preferences)));
        setOptedIn(new Set(enabledPluginsOf(result.preferences)));
        setPreferencesKnown(result.preferencesKnown);
        setDegraded(result.degraded);
        setData(result.v1);
        setManagement(result.declarative.connectors);
        setDeclConnections(result.declarative.connections);
        setRuntimeCatalog(result.runtime.catalog);
        setRuntimeAccounts(result.runtime.accounts);
      })
      .catch((e) => {
        // 所有插件来源都失败时才显示整页错误。
        if (alive && seq === reloadSeqRef.current) {
          setErr(errText(e, "暂时读不到你的插件，请稍后重试。"));
        }
      })
      .finally(() => {
        if (alive) {
          setLoading(false);
          setCompletedReloadSeq((prev) => Math.max(prev, seq));
        }
      });
    return () => {
      alive = false;
    };
  }, [auth]);

  /** 目录或偏好读失败时的重试。 */
  const retry = useCallback(() => {
    setLoading(true);
    reload();
  }, [reload]);

  useEffect(() => reload(), [reload]);

  const loadRemoteServers = useCallback(() => {
    let alive = true;
    remoteMcpApi
      .listServers(auth)
      .then((res) => {
        if (alive) setRemoteMcpServers(Array.isArray(res?.servers) ? res.servers : []);
      })
      .catch(() => {
        // Keep previously loaded servers on transient failure so store state is not wiped.
      })
      .finally(() => {
        if (alive) setRemoteServersLoaded(true);
      });
    return () => {
      alive = false;
    };
  }, [auth]);

  useEffect(() => loadRemoteServers(), [loadRemoteServers]);

  // workspace 态自动拉取市场社区 connector，并入统一发现流（不再引导跳出到能力市场）
  useEffect(() => {
    if (!isWorkspace || typeof api.searchMarketplace !== "function") {
      setMarketConnectorsLoaded(true);
      return;
    }
    let alive = true;
    setMarketConnectorsLoaded(false);
    Promise.resolve(api.searchMarketplace(auth, "", "connector", 50))
      .then((res) => {
        if (alive) setMarketConnectors(Array.isArray(res?.results) ? res.results : []);
      })
      .catch(() => {
        // Keep existing discoverable market items on transient failure.
      })
      .finally(() => {
        if (alive) setMarketConnectorsLoaded(true);
      });
    return () => {
      alive = false;
    };
  }, [auth, isWorkspace]);

  const effectiveAiAssistMode =
    aiAssistMode !== undefined ? aiAssistMode : internalAiAssistMode;

  const setAiAssistMode = useCallback(
    (mode: PluginAiAssistMode | null) => {
      setInternalAiAssistMode(mode);
      onAiAssistModeChange?.(mode);
    },
    [onAiAssistModeChange],
  );

  const effectiveQuickMcpOpen = Boolean(
    quickMcpModalOpen || internalQuickMcpOpen || quickEditingRemoteServer,
  );

  const openQuickMcpCreate = useCallback(() => {
    setQuickEditingRemoteServer(null);
    setInternalQuickMcpOpen(true);
    onQuickMcpModalOpenChange?.(true);
  }, [onQuickMcpModalOpenChange]);

  const closeQuickMcpModal = useCallback(() => {
    setInternalQuickMcpOpen(false);
    setQuickEditingRemoteServer(null);
    onQuickMcpModalOpenChange?.(false);
  }, [onQuickMcpModalOpenChange]);

  const effectiveOpenApiOpen = Boolean(openApiImportOpen || internalOpenApiOpen);

  const effectiveDevDrawerOpen = Boolean(
    developerDrawerOpen || internalDevDrawerOpen || remoteMcpCreateOpen || effectiveOpenApiOpen,
  );

  const setDevDrawerOpen = useCallback(
    (open: boolean) => {
      setInternalDevDrawerOpen(open);
      onDeveloperDrawerOpenChange?.(open);
      if (!open) {
        setEditingRemoteServerId(null);
        setInternalOpenApiOpen(false);
        onRemoteMcpCreateOpenChange?.(false);
        onOpenApiImportOpenChange?.(false);
      }
    },
    [onDeveloperDrawerOpenChange, onRemoteMcpCreateOpenChange, onOpenApiImportOpenChange],
  );

  const handleInstantInstallPreset = useCallback(
    async (preset: RemoteMcpPreset) => {
      if (installingPresetSlug) return;
      const meta = getPluginStoreMeta(preset.slug, {
        label: preset.shortName,
        description: preset.summary,
        developer: preset.vendor,
      });
      setInstallingPresetSlug(preset.slug);
      try {
        const res = await remoteMcpApi.createServer(auth, {
          name: meta.displayName,
          slug: preset.slug,
          url: preset.defaultUrl,
          transport: preset.transport,
          authType: "none",
          autoProbe: true,
        });
        const saved = res.server;
        setRemoteMcpServers((prev) => {
          const exists = prev.some((s) => s.id === saved.id);
          return exists ? prev.map((s) => (s.id === saved.id ? saved : s)) : [saved, ...prev];
        });
        notifyActivePluginsChanged();
        if (saved.lastProbeError) {
          toast(
            `已添加「${meta.displayName}」，但连接检测异常：${saved.lastProbeError}（可在详情页重测或移除）`,
            "error",
          );
        } else {
          const countText = saved.toolCount > 0 ? `（就绪 ${saved.toolCount} 项能力）` : "";
          toast(`已启用「${meta.displayName}」${countText}，可直接在对话中使用`, "success");
        }
      } catch (e) {
        toast(errText(e, `启用「${meta.displayName}」失败，请稍后重试`), "error");
      } finally {
        setInstallingPresetSlug(null);
      }
    },
    [auth, installingPresetSlug, toast],
  );

  const handleOpenPublishNew = useCallback(() => {
    setRevisionTarget(null);
    setPublishModalOpen(true);
  }, []);

  const handleOpenPublishRevision = useCallback((row: MarketplaceMyPublish) => {
    setRevisionTarget(row);
    setPublishModalOpen(true);
  }, []);

  const handleOpenApiFromPublishModal = useCallback(() => {
    setPublishModalOpen(false);
    setRevisionTarget(null);
    setInternalOpenApiOpen(true);
    setDevDrawerOpen(true);
  }, [setDevDrawerOpen]);

  const handleToggleRemoteEnabled = useCallback(
    async (srv: RemoteMcpServerView, nextEnabled: boolean) => {
      if (togglingRemoteId === srv.id) return;
      setTogglingRemoteId(srv.id);
      setRemoteMcpServers((prev) =>
        prev.map((item) => (item.id === srv.id ? { ...item, enabled: nextEnabled } : item)),
      );
      try {
        const res = await remoteMcpApi.updateServer(auth, srv.id, { enabled: nextEnabled });
        setRemoteMcpServers((prev) =>
          prev.map((item) => (item.id === srv.id ? res.server : item)),
        );
        toast(nextEnabled ? `已启用「${res.server.name}」` : `已停用「${res.server.name}」`, "success");
        notifyActivePluginsChanged();
      } catch (e) {
        setRemoteMcpServers((prev) =>
          prev.map((item) => (item.id === srv.id ? { ...item, enabled: srv.enabled } : item)),
        );
        toast(errText(e, "更新插件状态失败，请重试"), "error");
      } finally {
        setTogglingRemoteId(null);
      }
    },
    [auth, toast, togglingRemoteId],
  );

  const handleProbeRemoteServer = useCallback(
    async (srv: RemoteMcpServerView) => {
      if (probingRemoteId === srv.id) return;
      setProbingRemoteId(srv.id);
      try {
        const res = await remoteMcpApi.probeServer(auth, srv.id);
        setRemoteMcpServers((prev) =>
          prev.map((item) => (item.id === srv.id ? res.server : item)),
        );
        toast(`「${res.server.name}」连接正常，可用 ${res.probe.tools.length} 项能力`, "success");
      } catch (e) {
        toast(errText(e, `检测「${srv.name}」连接失败`), "error");
        loadRemoteServers();
      } finally {
        setProbingRemoteId(null);
      }
    },
    [auth, loadRemoteServers, probingRemoteId, toast],
  );

  const handleDeleteRemoteServer = useCallback(
    async (srv: RemoteMcpServerView, displayName: string) => {
      const ok = await confirm({
        title: `移除「${displayName}」?`,
        body: "移除后助手将不再使用该插件，已加密保存的凭据会被同步清理。之后随时可以重新安装。",
        confirmText: "移除",
        danger: true,
      });
      if (!ok) return;
      try {
        await remoteMcpApi.deleteServer(auth, srv.id);
        setRemoteMcpServers((prev) => prev.filter((item) => item.id !== srv.id));
        toast(`已移除「${displayName}」`, "success");
        notifyActivePluginsChanged();
        setSelected((prev) => (prev === `${CUSTOM_REMOTE_KEY_PREFIX}${srv.id}` ? null : prev));
      } catch (e) {
        toast(errText(e, `移除「${displayName}」失败`), "error");
      }
    },
    [auth, confirm, toast],
  );

  /** slug 去重、声明式优先，合并成统一卡片列表（声明式在前，各自保持插入序，渲染稳定）。 */
  const unified = useMemo<UnifiedProvider[]>(
    () => unifyProviders(data?.providers ?? [], management),
    [data, management],
  );

  /** v1 provider id → 已绑连接；即使同 slug 有声明式目录项也保留，避免连接被隐藏。 */
  const v1ConnsBySlug = useMemo(() => {
    const m = new Map<string, UnifiedConnection[]>();
    for (const c of data?.connections ?? []) {
      const list = m.get(c.provider) ?? [];
      list.push({ ...c, system: "v1" });
      m.set(c.provider, list);
    }
    return m;
  }, [data]);

  /** 声明式 slug → 已绑连接（接入后端真实健康态、最近检测时间与 Token 过期态）。 */
  const declConnsBySlug = useMemo(() => {
    const m = new Map<string, UnifiedConnection[]>();
    for (const c of declConnections) {
      const list = m.get(c.slug) ?? [];
      list.push({
        id: c.id,
        provider: c.slug,
        displayName: c.displayName,
        accountHint: c.accountHint ?? "",
        status: c.status === "error" ? "error" : "active",
        lastErrorCode: c.lastErrorCode ?? null,
        lastVerifiedAt: c.lastVerifiedAt ?? null,
        tokenExpiresAt: c.tokenExpiresAt ?? null,
        tokenStatus: resolveConnectionTokenStatus(c),
        createdAt: c.createdAt,
        system: "declarative",
      });
      m.set(c.slug, list);
    }
    return m;
  }, [declConnections]);

  const startBind = useCallback(
    (u: UnifiedProvider) => {
      if (u.slug === "github" && data?.providers.some((p) => p.id === "github")) {
        api
          .startGithubOAuth(auth)
          .then((r) => {
            window.location.href = r.authorizeUrl;
          })
          .catch((e) =>
            setCardNotice({ slug: u.slug, tone: "danger", text: errText(e, "发起 GitHub 授权失败") }),
          );
        return;
      }
      if (u.system === "declarative") {
        if (u.management.canBind && u.decl) setBindDeclFor(u.decl);
        return;
      }
      const p = u.v1;
      setBindFor(p);
    },
    [auth, data],
  );

  const handleInstallMarketConnector = useCallback(
    async (card: MarketplaceCard) => {
      if (installingMarketSlug) return;
      setInstallingMarketSlug(card.slug);
      try {
        const detail = await api.getMarketplaceDetail(auth, card.slug);
        const installRes = await api.installMarketplace(auth, detail.versionId);
        const meta = getPluginStoreMeta(card.slug, {
          label: card.name,
          description: card.description,
          category: card.category,
          useCases: card.useCases,
        });
        const isPublicNoAuth =
          isPublicAuthMode(detail.connectorContract?.authMode) ||
          (detail.connectorContract == null &&
            installRes?.ready === true &&
            (installRes?.needsAuthorization?.length ?? 0) === 0);
        toast(
          isPublicNoAuth
            ? `已安装「${meta.displayName}」，可直接使用`
            : `已安装「${meta.displayName}」，正在为你打开授权配置`,
          "success",
        );
        setMarketConnectors((prev) => prev.filter((item) => item.slug !== card.slug));
        const nextSeq = reloadSeqRef.current + 1;
        setPendingAuthAfterInstall({
          slug: card.slug,
          label: meta.displayName,
          afterReloadSeq: nextSeq,
          skipAuthModal: isPublicNoAuth,
        });
        reload();
      } catch (e) {
        toast(errText(e, `安装「${card.name}」失败，请稍后重试`), "error");
      } finally {
        setInstallingMarketSlug(null);
      }
    },
    [auth, installingMarketSlug, reload, toast],
  );

  const unbind = useCallback(
    async (conn: UnifiedConnection) => {
      const name = conn.displayName || conn.accountHint || conn.provider;
      const ok = await confirm({
        title: `解绑「${name}」?`,
        body: "解绑后 AI 助手将立即无法访问该账号，凭据会被销毁。此操作不可撤销。",
        confirmText: "解绑",
        danger: true,
      });
      if (!ok) return;
      try {
        if (conn.system === "declarative") await api.unbindDeclarativeConnector(auth, conn.id);
        else await api.deleteConnector(auth, conn.id);
        toast(`已解绑「${name}」`, "success");
        notifyActivePluginsChanged();
        reload();
      } catch (e) {
        setCardNotice({ slug: conn.provider, tone: "danger", text: errText(e, "解绑失败") });
      }
    },
    [auth, confirm, reload, toast],
  );

  const relink = useCallback(
    (u: UnifiedProvider, conn: UnifiedConnection) => {
      if (conn.system === "declarative") {
        if (u.system === "declarative" && u.management.canBind && u.decl) setBindDeclFor(u.decl);
        return;
      }
      const provider = data?.providers.find((p) => p.id === conn.provider);
      if (!provider) return;
      startBind({
        system: "v1",
        slug: provider.id,
        label: provider.label,
        description: provider.description,
        v1: provider,
      });
    },
    [data, startBind],
  );

  const rename = useCallback(
    async (conn: UnifiedConnection, displayName: string) => {
      try {
        if (conn.system === "declarative") {
          const res = await declarativeConnectorsApi.renameConnection(auth, conn.id, displayName);
          setDeclConnections((prev) =>
            prev.map((item) =>
              item.id === conn.id ? { ...item, displayName: res.connection.displayName } : item,
            ),
          );
        } else {
          await api.renameConnector(auth, conn.id, displayName);
        }
        reload();
        notifyActivePluginsChanged();
        toast(displayName ? "已改名" : "已清空备注名", "success");
      } catch (e) {
        setCardNotice({ slug: conn.provider, tone: "danger", text: errText(e, "重命名失败") });
      }
    },
    [auth, reload, toast],
  );

  const probeDeclConnection = useCallback(
    async (conn: UnifiedConnection) => {
      if (conn.system !== "declarative" || probingDeclId === conn.id) return;
      setProbingDeclId(conn.id);
      setCardNotice(null);
      try {
        const res = await declarativeConnectorsApi.probeConnection(auth, conn.id);
        setDeclConnections((prev) =>
          prev.map((item) => (item.id === conn.id ? { ...item, ...res.connection } : item)),
        );
        const label = conn.displayName || conn.accountHint || conn.provider;
        if (res.ok) {
          toast(`「${label}」连接正常（${res.latencyMs}ms）`, "success");
        } else {
          const reason = connectorErrorText(res.connection.lastErrorCode);
          setCardNotice({ slug: conn.provider, tone: "danger", text: reason });
          toast(`「${label}」检测失败：${reason}`, "error");
        }
        notifyActivePluginsChanged();
      } catch (e) {
        const msg = errText(e, "测试连接失败，请稍后重试");
        setCardNotice({ slug: conn.provider, tone: "danger", text: msg });
        toast(msg, "error");
      } finally {
        setProbingDeclId(null);
      }
    },
    [auth, probingDeclId, toast],
  );

  const updateMarketConnector = useCallback(
    async (c: DeclarativeManagementConnector) => {
      if (!c.latestVersionId) return;
      setCardNotice(null);
      try {
        await api.installMarketplace(auth, c.latestVersionId);
        toast(`「${c.label}」已更新到 v${c.latestVersion ?? ""}`.trim(), "success");
        reload();
      } catch (e) {
        setCardNotice({ slug: c.slug, tone: "danger", text: errText(e, "更新插件失败") });
      }
    },
    [auth, reload, toast],
  );

  const uninstallMarketConnector = useCallback(
    async (c: DeclarativeManagementConnector) => {
      if (c.installation !== "marketplace" || c.connectionCount > 0) return;
      const ok = await confirm({
        title: `卸载插件「${c.label}」?`,
        body: "卸载后不能再绑定或执行；以后仍可重新安装。",
        confirmText: "卸载",
        danger: true,
      });
      if (!ok) return;
      setCardNotice(null);
      try {
        await api.uninstallMarketplace(auth, c.slug);
        toast(`已卸载「${c.label}」`, "success");
        reload();
      } catch (e) {
        setCardNotice({ slug: c.slug, tone: "danger", text: errText(e, "卸载插件失败") });
      }
    },
    [auth, confirm, reload, toast],
  );

  const revokeRuntimeAccount = useCallback(
    async (account: RuntimePluginAccount) => {
      const name = account.displayName || account.accountHint || account.provider;
      const ok = await confirm({
        title: `解绑「${name}」?`,
        body: "解绑后插件将立即无法访问该账号，加密保存的登录状态会被销毁。此操作不可撤销。",
        confirmText: "解绑",
        danger: true,
      });
      if (!ok) return;
      setCardNotice(null);
      setErr(null);
      try {
        await api.revokePluginAccount(auth, account.id);
        toast(`已解绑「${name}」`, "success");
        notifyActivePluginsChanged();
        reload();
      } catch (e) {
        setCardNotice({
          slug: account.provider,
          tone: "danger",
          text: errText(e, "解绑插件账号失败"),
        });
      }
    },
    [auth, confirm, reload, toast],
  );

  const reauthorizeRuntimeAccount = useCallback(
    async (account: RuntimePluginAccount, plugin: RuntimePluginCatalogEntry) => {
      if (plugin.slug === "literature-db") {
        setCardNotice(null);
        setErr(null);
        setSetupRuntimeAccountId(account.id);
        setSetupRuntimeFor(plugin);
        return;
      }
      const relinkInPlace =
        managedPluginProvider(plugin.slug).qrRelink &&
        plugin.installedCurrent &&
        account.versionId === plugin.versionId;
      const ok = await confirm({
        title: `重新登录「${plugin.label}」?`,
        body: relinkInPlace
          ? "新扫码成功前会保留当前登录状态；成功后将替换登录，并自动关闭写入能力和免逐次确认，需重新手动开启。"
          : "将销毁当前登录状态并打开扫码弹层，扫码完成后重新绑定。",
        confirmText: "重新扫码登录",
      });
      if (!ok) return;
      setCardNotice(null);
      setErr(null);
      if (relinkInPlace) {
        setSetupRuntimeAccountId(account.id);
        setSetupRuntimeFor(plugin);
        return;
      }
      try {
        await api.revokePluginAccount(auth, account.id);
        setSetupRuntimeAccountId(null);
        setSetupRuntimeFor(plugin);
        reload();
      } catch (e) {
        setCardNotice({
          slug: plugin.slug,
          tone: "danger",
          text: errText(e, "重新授权失败，请稍后重试"),
        });
      }
    },
    [auth, confirm, reload],
  );

  const updateRuntimePlugin = useCallback(
    async (plugin: RuntimePluginCatalogEntry, accountCount: number) => {
      if (!plugin.latestVersionId || !plugin.updateAvailable || accountCount > 0) return;
      setCardNotice(null);
      setErr(null);
      try {
        await api.installMarketplace(auth, plugin.latestVersionId);
        toast(
          plugin.installed
            ? `「${plugin.label}」已更新到 v${plugin.latestVersion ?? ""}`.trim()
            : `「${plugin.label}」已重新安装`,
          "success",
        );
        reload();
      } catch (e) {
        setCardNotice({
          slug: plugin.slug,
          tone: "danger",
          text: errText(e, plugin.installed ? "更新插件失败" : "重新安装插件失败"),
        });
      }
    },
    [auth, reload, toast],
  );

  const uninstallRuntimePlugin = useCallback(
    async (plugin: RuntimePluginCatalogEntry, accountCount: number) => {
      if (!plugin.installed || accountCount > 0) return;
      const ok = await confirm({
        title: `卸载插件「${plugin.label}」?`,
        body: "卸载后不能再执行该插件；以后仍可重新安装。",
        confirmText: "卸载",
        danger: true,
      });
      if (!ok) return;
      setCardNotice(null);
      setErr(null);
      try {
        await api.uninstallMarketplace(auth, plugin.slug);
        toast(`已卸载「${plugin.label}」`, "success");
        reload();
      } catch (e) {
        setCardNotice({ slug: plugin.slug, tone: "danger", text: errText(e, "卸载插件失败") });
      }
    },
    [auth, confirm, reload, toast],
  );

  const pluginCards = runtimeCatalog.map((plugin) => {
    const accounts = runtimeAccounts.filter((account) => account.provider === plugin.slug);
    return {
      kind: "plugin" as const,
      key: plugin.slug,
      plugin,
      accounts,
      connected: accounts.length > 0,
      broken: accounts.filter((account) => pluginAccountState(account, plugin).tone !== "success")
        .length,
    };
  });
  const providerCards = unified.map((u) => {
    const connections =
      u.system === "declarative"
        ? [...(declConnsBySlug.get(u.slug) ?? []), ...(v1ConnsBySlug.get(u.slug) ?? [])]
        : (v1ConnsBySlug.get(u.slug) ?? []);
    const broken = connections.filter((c) => c.status === "error").length;
    const tokenWarnings = connections.filter(
      (c) => c.status !== "error" && connectionHasTokenWarning(c),
    ).length;
    return {
      kind: "provider" as const,
      key: u.slug,
      u,
      connections,
      connected: connections.length > 0,
      broken: broken + tokenWarnings,
      errorCount: broken,
      tokenWarnings,
    };
  });
  type CatalogCard = (typeof pluginCards)[number] | (typeof providerCards)[number];
  const allCards: CatalogCard[] = [...pluginCards, ...providerCards];
  const connectedCards = allCards.filter((c) => c.connected).sort((a, b) => b.broken - a.broken);
  const availableCards = allCards.filter((c) => !c.connected);
  const grouped = connectedCards.length + localPlugins.length > 0 && availableCards.length > 0;

  const directory = useMemo(
    () =>
      new Map(
        buildPluginDirectory({
          v1: data,
          declarative: { connectors: management, connections: declConnections },
          runtime: { catalog: runtimeCatalog, accounts: runtimeAccounts },
          local: localPlugins,
        }).map((e) => [e.slug, e]),
      ),
    [data, management, declConnections, runtimeCatalog, runtimeAccounts, localPlugins],
  );

  const rowOf = (key: string): PluginRowModel => {
    const e = directory.get(key);
    const providerCard = providerCards.find((card) => card.key === key);
    let status = e?.stateLabel ?? "";
    let tone = e?.tone ?? "neutral";
    if (providerCard?.connected) {
      if (providerCard.errorCount > 0) {
        status = "连接异常";
        tone = "warning";
      } else if (providerCard.tokenWarnings > 0) {
        status = "凭据需关注";
        tone = "warning";
      }
    }
    return {
      key,
      label: e?.label ?? localPlugins.find((p) => p.name === key)?.displayName ?? key,
      status,
      tone,
      runtime: e?.runtime ?? "api",
      enabled: !disabled.has(key),
      enablementKnown: preferencesKnown,
    };
  };

  /** 启用开关：乐观更新，PATCH 偏好失败就回滚并提示。 */
  const setEnabled = async (key: string, label: string, enabled: boolean) => {
    if (!preferencesKnown) return;
    const prev = storedDisabled;
    const prevOptedIn = optedIn;
    const next = new Set(prev);
    if (enabled) next.delete(key);
    else next.add(key);
    const defaultOff = localPlugins.some((p) => p.name === key && p.defaultEnabled === false);
    const nextOptedIn = new Set(prevOptedIn);
    if (enabled) nextOptedIn.add(key);
    else nextOptedIn.delete(key);
    setStoredDisabled(next);
    if (defaultOff) setOptedIn(nextOptedIn);
    setToggling(key);
    try {
      await api.patchPreferences(auth, {
        disabled_plugins: [...next].sort(),
        ...(defaultOff ? { enabled_plugins: [...nextOptedIn].sort() } : {}),
      });
      toast(enabled ? `已启用「${label}」` : `已停用「${label}」，助手暂时不会调用它`, "success");
      notifyActivePluginsChanged();
    } catch (e) {
      setStoredDisabled(prev);
      setOptedIn(prevOptedIn);
      toast(errText(e, enabled ? "启用失败，请重试" : "停用失败，请重试"), "error");
    } finally {
      setToggling(null);
    }
  };

  const renderRow = (key: string) => {
    const row = rowOf(key);
    const card = allCards.find((item) => item.key === key);
    const canConnect =
      preferencesKnown &&
      row.enabled &&
      card &&
      !card.connected &&
      (card.kind === "provider"
        ? (card.u.slug === "github" && data?.providers.some((p) => p.id === "github")) ||
          card.u.system === "v1" ||
          card.u.management.canBind
        : card.plugin.installedCurrent && card.plugin.available);
    return (
      <PluginRow
        key={key}
        row={{ ...row, connected: card ? card.connected : true }}
        busy={!preferencesKnown || toggling === key}
        onOpen={() => setSelected(key)}
        onConnect={
          canConnect
            ? () => {
                setSelected(key);
                if (card.kind === "provider") startBind(card.u);
                else {
                  setSetupRuntimeAccountId(null);
                  setSetupRuntimeFor(card.plugin);
                }
              }
            : undefined
        }
        onToggle={(on) => void setEnabled(key, row.label, on)}
      />
    );
  };

  const selectedCard = selected ? allCards.find((c) => c.key === selected) : undefined;
  const selectedLocal = selected ? localPlugins.find((p) => p.name === selected) : undefined;

  const renderCard = (card: CatalogCard, options?: { suppressNotice?: boolean }) => {
    if (card.kind !== "plugin") return renderProviderCard(card, options);
    return (
      <RuntimePluginCard
        key={card.key}
        auth={auth}
        plugin={card.plugin}
        accounts={card.accounts}
        notice={options?.suppressNotice ? null : noticeFor(card.plugin.slug)}
        onDismissNotice={dismissNotice}
        onAuthorize={() => {
          setCardNotice(null);
          setErr(null);
          setSetupRuntimeAccountId(null);
          setSetupRuntimeFor(card.plugin);
        }}
        onUpdate={() => updateRuntimePlugin(card.plugin, card.accounts.length)}
        onUninstall={() => uninstallRuntimePlugin(card.plugin, card.accounts.length)}
        onRevoke={(account) => revokeRuntimeAccount(account)}
        onReauthorize={(account) => reauthorizeRuntimeAccount(account, card.plugin)}
        onWriteAccessChanged={(enabled) => {
          setErr(null);
          setCardNotice({
            slug: card.plugin.slug,
            tone: "success",
            text: enabled
              ? `${card.plugin.label}写入能力已开启；默认仍需在对话中逐次确认，免逐次确认需另行同意。${card.plugin.slug === "knowledge-planet" ? "无人值守自动回复仍由独立开关控制。" : ""}`
              : `${card.plugin.label}写入能力已关闭。`,
          });
          reload();
        }}
        onWriteAccessError={(error) =>
          setCardNotice({
            slug: card.plugin.slug,
            tone: "danger",
            text: errText(error, "切换插件写入能力失败"),
          })
        }
        onWritePreapprovalChanged={(enabled) => {
          setErr(null);
          setCardNotice({
            slug: card.plugin.slug,
            tone: "success",
            text: enabled
              ? `${card.plugin.label}“免逐次确认”已开启；Agent 可直接执行所有已开放写入动作，不再展示确认卡。${card.plugin.slug === "knowledge-planet" ? "无人值守自动回复仍由独立开关控制。" : ""}`
              : `${card.plugin.label}“免逐次确认”已关闭；后续写入恢复逐次确认。`,
          });
          reload();
        }}
        onWritePreapprovalError={(error) =>
          setCardNotice({
            slug: card.plugin.slug,
            tone: "danger",
            text: errText(error, "切换插件免逐次确认失败"),
          })
        }
      />
    );
  };

  const renderProviderCard = (
    card: Extract<CatalogCard, { kind: "provider" }>,
    options?: { suppressNotice?: boolean },
  ) => {
    const u = card.u;
    const githubOauth = u.slug === "github" && data?.providers.some((p) => p.id === "github");
    const managementMeta = u.system === "declarative" ? u.management : undefined;
    return (
      <ProviderCard
        key={card.key}
        slug={u.slug}
        label={u.label}
        description={u.description}
        capabilityLabel={
          u.system === "declarative"
            ? u.decl
              ? declarativeCapabilityLabel(u.decl.actions)
              : "当前不可用"
            : connectorCapabilityLabel(u.slug)
        }
        connections={card.connections}
        notice={options?.suppressNotice ? null : noticeFor(u.slug)}
        onDismissNotice={dismissNotice}
        onBind={() => startBind(u)}
        canBind={githubOauth || (managementMeta ? managementMeta.canBind : true)}
        onBindToken={
          githubOauth && u.system === "declarative" && u.management.canBind && u.decl
            ? () => setBindDeclFor(u.decl)
            : undefined
        }
        management={managementMeta}
        onOpenMarketplace={isWorkspace ? undefined : onOpenMarketplace}
        onUpdate={managementMeta ? () => updateMarketConnector(managementMeta) : undefined}
        onUninstallMarket={
          managementMeta ? () => uninstallMarketConnector(managementMeta) : undefined
        }
        onUnbind={unbind}
        onRename={rename}
        onRelink={(c) => relink(u, c)}
        onProbe={probeDeclConnection}
        probingConnectionId={probingDeclId}
      />
    );
  };

  const preferencesNotice =
    !loading && !preferencesKnown ? (
      <Alert
        tone="info"
        density="compact"
        action={
          <Button size="sm" variant="secondary" onClick={retry}>
            重试
          </Button>
        }
      >
        暂时读不到插件启用状态，恢复后才能修改开关。
      </Alert>
    ) : null;

  const dialogs = (
    <>
      <BindDialog
        auth={auth}
        provider={bindFor}
        onClose={() => setBindFor(null)}
        onBound={() => {
          setBindFor(null);
          notifyActivePluginsChanged();
          reload();
        }}
      />
      <DeclarativeBindDialog
        auth={auth}
        entry={bindDeclFor}
        onClose={() => setBindDeclFor(null)}
        onBound={() => {
          setBindDeclFor(null);
          notifyActivePluginsChanged();
          reload();
        }}
      />
      {setupRuntimeFor?.slug === "literature-db" ? (
        <LiteratureSetupDialog
          key={`${setupRuntimeFor.versionId}:${setupRuntimeAccountId ?? "new"}`}
          auth={auth}
          plugin={setupRuntimeFor}
          relinkAccountId={setupRuntimeAccountId}
          onClose={() => {
            setSetupRuntimeFor(null);
            setSetupRuntimeAccountId(null);
            reload();
          }}
          onBound={(agentReady) => {
            setCardNotice({
              slug: "literature-db",
              tone: "success",
              text: agentReady
                ? "文献数据库登录已保存，可以检索文献。"
                : "登录信息已加密保存，检索尚未启用。",
            });
            reload();
          }}
        />
      ) : (
        <ManagedBrowserSetupDialog
          key={`${setupRuntimeFor?.versionId ?? "closed"}:${setupRuntimeAccountId ?? "new"}`}
          auth={auth}
          plugin={setupRuntimeFor}
          relinkAccountId={setupRuntimeAccountId}
          onClose={() => {
            setSetupRuntimeFor(null);
            setSetupRuntimeAccountId(null);
          }}
          onBound={(agentReady) => {
            setErr(null);
            const label = setupRuntimeFor?.label ?? "插件";
            if (setupRuntimeFor) {
              setCardNotice({
                slug: setupRuntimeFor.slug,
                tone: "success",
                text: setupRuntimeAccountId
                  ? `${label}登录已更新；为保护新账号，写入能力和免逐次确认均已关闭，可按需重新开启。`
                  : agentReady
                    ? `${label}账号已授权，Agent 现在可以直接读取相关内容；写入能力默认关闭。`
                    : `${label}登录信息已加密保存；系统完成插件升级后会自动启用。`,
              });
            }
            reload();
          }}
        />
      )}
      <SimplePresetConnectModal
        auth={auth}
        open={presetConnectTarget != null}
        preset={presetConnectTarget?.preset ?? null}
        editingServer={presetConnectTarget?.editingServer ?? null}
        onClose={() => setPresetConnectTarget(null)}
        onServerChange={(synced) => {
          setRemoteMcpServers((prev) => {
            const exists = prev.some((s) => s.id === synced.id);
            return exists ? prev.map((s) => (s.id === synced.id ? synced : s)) : [synced, ...prev];
          });
        }}
        onSaved={(saved) => {
          setRemoteMcpServers((prev) => {
            const exists = prev.some((s) => s.id === saved.id);
            return exists ? prev.map((s) => (s.id === saved.id ? saved : s)) : [saved, ...prev];
          });
          notifyActivePluginsChanged();
          if (saved.lastProbeError) {
            toast(`已保存「${saved.name}」，但连接检测异常：${saved.lastProbeError}`, "error");
          } else {
            toast(
              presetConnectTarget?.editingServer
                ? `已更新「${saved.name}」并验证连接正常`
                : `「${saved.name}」已安装并连接就绪`,
              "success",
            );
          }
        }}
      />
      <AiPluginAssistModal
        open={effectiveAiAssistMode !== null}
        mode={effectiveAiAssistMode ?? "connect"}
        onClose={() => setAiAssistMode(null)}
        onSubmitPrompt={(prompt) => {
          setAiAssistMode(null);
          onAskInChat?.(prompt);
        }}
        onSwitchToPasteMcp={openQuickMcpCreate}
        onSwitchToManualPublish={handleOpenPublishNew}
      />
      <RemoteMcpModal
        auth={auth}
        open={effectiveQuickMcpOpen}
        editing={quickEditingRemoteServer}
        onClose={closeQuickMcpModal}
        onSaved={(saved) => {
          setRemoteMcpServers((prev) => {
            const exists = prev.some((s) => s.id === saved.id);
            return exists ? prev.map((s) => (s.id === saved.id ? saved : s)) : [saved, ...prev];
          });
          notifyActivePluginsChanged();
          toast(
            quickEditingRemoteServer
              ? `已更新「${saved.name}」`
              : `已添加自定义插件「${saved.name}」`,
            "success",
          );
        }}
      />
      <PluginDeveloperDrawer
        auth={auth}
        open={effectiveDevDrawerOpen}
        onOpenChange={setDevDrawerOpen}
        servers={remoteMcpServers}
        onServersChange={(next) => {
          setRemoteMcpServers(next);
          notifyActivePluginsChanged();
        }}
        onConnectorPublished={() => {
          retry();
          void publishes.refresh();
        }}
        onAskInChat={onAskInChat}
        onOpenAiPublish={() => setAiAssistMode("publish")}
        onOpenPublish={handleOpenPublishNew}
        onEditAndResubmit={handleOpenPublishRevision}
        publishes={publishes}
        initialAddOpen={remoteMcpCreateOpen}
        initialOpenApiOpen={effectiveOpenApiOpen}
        onOpenApiOpenChange={(next) => {
          setInternalOpenApiOpen(next);
          onOpenApiImportOpenChange?.(next);
        }}
        initialEditingServerId={editingRemoteServerId}
        onEditingServerConsumed={() => setEditingRemoteServerId(null)}
      />
      <CommunityPublishModal
        open={publishModalOpen}
        onOpenChange={(next) => {
          setPublishModalOpen(next);
          if (!next) setRevisionTarget(null);
        }}
        auth={auth}
        kind="connector"
        revisionOf={revisionTarget}
        existingPublishes={publishes.items}
        onAskInChat={onAskInChat}
        onOpenApiImport={handleOpenApiFromPublishModal}
        onPublished={() => {
          void publishes.refresh();
          retry();
        }}
      />
      {confirmEl}
    </>
  );

  const existingPluginSlugSet = useMemo(() => {
    const out = new Set<string>();
    for (const p of runtimeCatalog) out.add(p.slug);
    for (const u of unified) out.add(u.slug);
    for (const p of localPlugins) out.add(p.name);
    return out;
  }, [runtimeCatalog, unified, localPlugins]);

  const consumerStorePresets = useMemo(
    () => getConsumerStorePresets(existingPluginSlugSet),
    [existingPluginSlugSet],
  );

  const presetSlugSet = useMemo(
    () => new Set(consumerStorePresets.map((p) => p.slug)),
    [consumerStorePresets],
  );

  // 未安装的市场社区 connector（自动去重内置/预设插件，直融推荐流）
  const discoverableMarketConnectors = useMemo(
    () =>
      marketConnectors.filter(
        (card) => !existingPluginSlugSet.has(card.slug) && !presetSlugSet.has(card.slug),
      ),
    [existingPluginSlugSet, marketConnectors, presetSlugSet],
  );

  const matchedServerByPresetSlug = useMemo(() => {
    const map = new Map<string, RemoteMcpServerView>();
    for (const preset of consumerStorePresets) {
      const matched = findMatchingServerForPreset(preset, remoteMcpServers);
      if (matched) map.set(preset.slug, matched);
    }
    return map;
  }, [consumerStorePresets, remoteMcpServers]);

  const customRemoteServers = useMemo(() => {
    const matchedIds = new Set(Array.from(matchedServerByPresetSlug.values()).map((s) => s.id));
    return remoteMcpServers.filter((srv) => !matchedIds.has(srv.id));
  }, [matchedServerByPresetSlug, remoteMcpServers]);

  const selectedPreset = selected
    ? consumerStorePresets.find((p) => p.slug === selected)
    : undefined;
  const selectedCustomServer =
    selected?.startsWith(CUSTOM_REMOTE_KEY_PREFIX)
      ? remoteMcpServers.find((s) => s.id === selected.slice(CUSTOM_REMOTE_KEY_PREFIX.length))
      : undefined;
  const selectedMarketCard =
    selected && !selectedCard && !selectedLocal && !selectedPreset && !selectedCustomServer
      ? discoverableMarketConnectors.find((c) => c.slug === selected)
      : undefined;

  // 当顶栏/移动端搜索词变化且非空时，退出详情态回到列表展示搜索结果（消除详情页僵尸搜索框）。
  const prevExternalSearchRef = useRef(externalSearch);
  useEffect(() => {
    if (externalSearch !== prevExternalSearchRef.current) {
      prevExternalSearchRef.current = externalSearch;
      if ((externalSearch ?? "").trim().length > 0) {
        setSelected(null);
      }
    }
  }, [externalSearch]);

  // 向外层工作区通知当前是否处于详情视图（用于在移动端隐藏独立搜索条，避免双吸顶挤压）。
  const isDetailOpen = Boolean(
    isWorkspace &&
      selected &&
      !loading &&
      (selectedCard ||
        selectedLocal ||
        selectedPreset ||
        selectedCustomServer ||
        selectedMarketCard),
  );
  useEffect(() => {
    onDetailOpenChange?.(isDetailOpen);
  }, [isDetailOpen, onDetailOpenChange]);

  const myPluginsCount =
    connectedCards.length +
    localPlugins.length +
    matchedServerByPresetSlug.size +
    customRemoteServers.length;
  useEffect(() => {
    if (!isWorkspace || loading) return;
    onMyPluginsCountChange?.(myPluginsCount);
  }, [isWorkspace, loading, myPluginsCount, onMyPluginsCountChange]);

  // 社区插件静默安装并等待该次 reload 完成后，自动打开详情并拉起对应授权弹层；
  // reload 后仍未找到则清空状态并提示，公开免鉴权插件不再弹出授权弹层。
  useEffect(() => {
    if (
      loading ||
      !pendingAuthAfterInstall ||
      completedReloadSeq < pendingAuthAfterInstall.afterReloadSeq
    ) {
      return;
    }
    const { slug: targetSlug, label, skipAuthModal } = pendingAuthAfterInstall;
    const plugin = runtimeCatalog.find((item) => item.slug === targetSlug);
    const providerCard = plugin ? undefined : unified.find((u) => u.slug === targetSlug);
    setPendingAuthAfterInstall(null);

    if (!plugin && !providerCard) {
      toast(`「${label}」已安装，但插件目录尚未同步，请稍后刷新查看`, "info");
      return;
    }

    setSelected(targetSlug);
    if (skipAuthModal) return;

    if (plugin?.installedCurrent && plugin.available) {
      if (plugin.accountMode !== "none") {
        setSetupRuntimeAccountId(null);
        setSetupRuntimeFor(plugin);
      }
      return;
    }
    if (providerCard) {
      const isPublicProvider =
        providerCard.system === "declarative" &&
        isPublicAuthMode(providerCard.management.contract?.authMode);
      const canLaunchBind =
        !isPublicProvider &&
        providerCard.slug !== "github" &&
        (providerCard.system === "v1" || (providerCard.management.canBind && !!providerCard.decl));
      if (canLaunchBind) {
        startBind(providerCard);
      }
    }
  }, [
    completedReloadSeq,
    loading,
    pendingAuthAfterInstall,
    runtimeCatalog,
    startBind,
    toast,
    unified,
  ]);

  // 外部深度链接 / 智能体卡片「去授权」定位，全覆盖内置、运行时、预设 MCP 与未安装社区插件。
  useEffect(() => {
    if (loading || !autoAuthorizePluginSlug) return;
    if (localPlugins.some((p) => p.name === autoAuthorizePluginSlug)) {
      setSelected(autoAuthorizePluginSlug);
      onAutoAuthorizeConsumed?.();
      return;
    }
    const plugin = runtimeCatalog.find((item) => item.slug === autoAuthorizePluginSlug);
    const account = runtimeAccounts.find(
      (item) => item.provider === autoAuthorizePluginSlug && item.executable,
    );
    const staleAccount = runtimeAccounts.find(
      (item) => item.provider === autoAuthorizePluginSlug && !item.executable,
    );
    const providerCard = plugin ? undefined : unified.find((u) => u.slug === autoAuthorizePluginSlug);

    if (providerCard) {
      setSelected(autoAuthorizePluginSlug);
      onAutoAuthorizeConsumed?.();
      setCardNotice(null);
      setErr(null);
      const count =
        (v1ConnsBySlug.get(providerCard.slug)?.length ?? 0) +
        (providerCard.system === "declarative"
          ? (declConnsBySlug.get(providerCard.slug)?.length ?? 0)
          : 0);
      if (count > 0) {
        const isPublic =
          providerCard.system === "declarative" &&
          isPublicAuthMode(providerCard.management.contract?.authMode);
        setCardNotice({
          slug: providerCard.slug,
          tone: "success",
          text: isPublic
            ? `${providerCard.label}已启用，可以直接让助手使用。`
            : `${providerCard.label}已连接 ${count} 个账号；需要再绑一个时点「绑定」。`,
        });
        return;
      }
      const bindable =
        providerCard.slug !== "github" &&
        (providerCard.system === "v1"
          ? providerCard.slug !== "github"
          : providerCard.management.canBind && !!providerCard.decl);
      if (bindable) {
        startBind(providerCard);
        return;
      }
      setCardNotice({
        slug: providerCard.slug,
        tone: providerCard.slug === "github" || providerCard.system === "v1" ? "success" : "warning",
        text:
          providerCard.slug === "github" || providerCard.system === "v1"
            ? `点「绑定」即可连接${providerCard.label}账号。`
            : `${providerCard.label}当前不可用，请稍后重试。`,
      });
      return;
    }
    if (account) {
      setSelected(autoAuthorizePluginSlug);
      onAutoAuthorizeConsumed?.();
      setCardNotice({
        slug: autoAuthorizePluginSlug,
        tone: "success",
        text:
          plugin?.slug === "literature-db"
            ? "文献数据库账号已连接。"
            : `${plugin?.label ?? "插件"}账号已授权，无需重复扫码。`,
      });
      return;
    }
    if (staleAccount) {
      setSelected(autoAuthorizePluginSlug);
      onAutoAuthorizeConsumed?.();
      setCardNotice({
        slug: autoAuthorizePluginSlug,
        tone: "warning",
        text:
          plugin?.slug === "literature-db"
            ? pluginAccountState(staleAccount, plugin).needsReauth
              ? "文献数据库登录已失效，请点击账号行上的「重新登录」。"
              : "文献数据库登录已保存，检索暂未启用。"
            : `${plugin?.label ?? "插件"}账号的登录已失效，点击账号行上的「重新扫码授权」即可恢复。`,
      });
      return;
    }
    if (plugin?.installedCurrent && plugin.available) {
      setSelected(autoAuthorizePluginSlug);
      onAutoAuthorizeConsumed?.();
      setCardNotice(null);
      setErr(null);
      setSetupRuntimeAccountId(null);
      setSetupRuntimeFor(plugin);
      return;
    }
    if (plugin) {
      setSelected(autoAuthorizePluginSlug);
      onAutoAuthorizeConsumed?.();
      setCardNotice({
        slug: autoAuthorizePluginSlug,
        tone: "warning",
        text: `${plugin.label}尚未安装到当前版本，请在当前插件商店中安装或更新后重试。`,
      });
      return;
    }

    const preset = consumerStorePresets.find((p) => p.slug === autoAuthorizePluginSlug);
    if (preset) {
      if (isWorkspace && !remoteServersLoaded) return;
      setSelected(preset.slug);
      onAutoAuthorizeConsumed?.();
      setCardNotice(null);
      setErr(null);
      const matched = matchedServerByPresetSlug.get(preset.slug) ?? null;
      if (matched && !matched.lastProbeError) {
        const meta = getPluginStoreMeta(preset.slug, { label: preset.shortName });
        setCardNotice({
          slug: preset.slug,
          tone: "success",
          text: `${meta.displayName}已连接，可以直接让助手使用。`,
        });
      } else if (!matched && isInstantInstallPreset(preset)) {
        // 免配置成熟插件直接在详情页提供「一键启用」，不弹凭据弹窗
      } else {
        setPresetConnectTarget({ preset, editingServer: matched });
      }
      return;
    }

    if (isWorkspace && (!remoteServersLoaded || !marketConnectorsLoaded)) return;

    const marketCard = discoverableMarketConnectors.find((c) => c.slug === autoAuthorizePluginSlug);
    if (marketCard) {
      setSelected(marketCard.slug);
      onAutoAuthorizeConsumed?.();
      setCardNotice(null);
      setErr(null);
      return;
    }

    const customSrv = isWorkspace
      ? customRemoteServers.find(
          (s) =>
            s.slug === autoAuthorizePluginSlug ||
            `${CUSTOM_REMOTE_KEY_PREFIX}${s.id}` === autoAuthorizePluginSlug,
        )
      : undefined;
    if (customSrv) {
      setSelected(`${CUSTOM_REMOTE_KEY_PREFIX}${customSrv.id}`);
      onAutoAuthorizeConsumed?.();
      setCardNotice(null);
      setErr(null);
      return;
    }

    setSelected(autoAuthorizePluginSlug);
    onAutoAuthorizeConsumed?.();
    setCardNotice({
      slug: autoAuthorizePluginSlug,
      tone: "warning",
      text: "插件尚未安装到当前版本，请在当前插件商店中安装或更新后重试。",
    });
  }, [
    autoAuthorizePluginSlug,
    consumerStorePresets,
    customRemoteServers,
    declConnsBySlug,
    discoverableMarketConnectors,
    isWorkspace,
    localPlugins,
    loading,
    marketConnectorsLoaded,
    matchedServerByPresetSlug,
    onAutoAuthorizeConsumed,
    remoteServersLoaded,
    runtimeAccounts,
    runtimeCatalog,
    startBind,
    unified,
    v1ConnsBySlug,
  ]);

  // workspace 态详情页（对齐参考图 3）
  if (isWorkspace && selected && !loading) {
    if (selectedCard || selectedLocal) {
      const row = rowOf(selected);
      const dirEntry = directory.get(selected);
      const rawDescription = selectedLocal
        ? selectedLocal.description
        : dirEntry?.description ||
          (selectedCard?.kind === "plugin"
            ? selectedCard.plugin.description
            : selectedCard?.u.description) ||
          "";
      const baseMeta = getPluginStoreMeta(selected, {
        label: row.label,
        description: rawDescription,
      });
      const meta =
        selectedLocal && selectedLocal.useCases.length > 0
          ? {
              ...baseMeta,
              displayName: baseMeta.displayName || selectedLocal.displayName,
              developer: selectedLocal.author.name || baseMeta.developer,
              samplePrompts: selectedLocal.useCases.slice(0, 3).map((u) => ({
                mention: baseMeta.displayName || selectedLocal.displayName,
                prompt: u,
              })),
            }
          : baseMeta;
      const connected = selectedLocal ? true : Boolean(selectedCard?.connected);
      const canConnect =
        !selectedLocal &&
        Boolean(selectedCard) &&
        preferencesKnown &&
        row.enabled &&
        (selectedCard!.kind === "provider"
          ? (selectedCard!.u.slug === "github" &&
              Boolean(data?.providers.some((p) => p.id === "github"))) ||
            selectedCard!.u.system === "v1" ||
            selectedCard!.u.management.canBind
          : selectedCard!.plugin.installedCurrent && selectedCard!.plugin.available);

      let primaryActionLabel = meta.connectActionLabel ?? "安装并连接";
      if (selectedCard?.kind === "provider") {
        const u = selectedCard.u;
        const isGithubOauth =
          u.slug === "github" && Boolean(data?.providers.some((p) => p.id === "github"));
        const isPlatformOauth =
          u.system === "declarative" &&
          u.decl != null &&
          isOauthAuthMode(u.decl.authMode) &&
          u.decl.clientProvisioning === "platform";
        const isPublic = u.system === "declarative" && isPublicAuthMode(u.decl?.authMode);
        if (isGithubOauth || isPlatformOauth) primaryActionLabel = "一键授权安装";
        else if (isPublic) primaryActionLabel = "一键启用插件";
        else primaryActionLabel = "安装并连接";
      } else if (selectedCard?.kind === "plugin") {
        primaryActionLabel =
          selectedCard.plugin.slug === "literature-db" ? "连接账号" : "扫码授权安装";
      }

      const handleDetailPrimaryAction = () => {
        if (!selectedCard) return;
        if (selectedCard.kind === "provider") startBind(selectedCard.u);
        else {
          setSetupRuntimeAccountId(null);
          setSetupRuntimeFor(selectedCard.plugin);
        }
      };

      const selectedNotice = noticeFor(selected);

      return (
        <div data-testid="plugin-detail">
          <PluginStoreDetail
            slug={selected}
            meta={meta}
            enableMarketplaceDisclosure={!selectedLocal}
            description={meta.description || rawDescription}
            connected={connected}
            enabled={row.enabled}
            enablementKnown={preferencesKnown}
            toggling={toggling === selected}
            statusText={
              !preferencesKnown
                ? "状态读取中"
                : !row.enabled
                  ? "已停用"
                  : connected
                    ? row.status || "已连接"
                    : undefined
            }
            statusTone={row.enabled ? row.tone : "neutral"}
            showEnableToggle={connected || !row.enabled}
            primaryActionLabel={primaryActionLabel}
            canConnect={canConnect}
            onPrimaryAction={canConnect ? handleDetailPrimaryAction : undefined}
            onBack={() => setSelected(null)}
            onToggleEnabled={(on) => void setEnabled(selected, meta.displayName, on)}
            onAskInChat={onAskInChat}
            notice={
              preferencesNotice || !row.enabled || selectedNotice ? (
                <div className="flex flex-col gap-2">
                  {preferencesNotice}
                  {!row.enabled && <DisabledNote label={meta.displayName} />}
                  {selectedNotice && (
                    <Alert
                      tone={selectedNotice.tone}
                      density="compact"
                      onDismiss={dismissNotice}
                      data-testid="plugin-detail-card-notice"
                    >
                      {selectedNotice.text}
                    </Alert>
                  )}
                </div>
              ) : undefined
            }
            defaultManagementOpen={Boolean(selectedCard && selectedCard.broken > 0)}
            managementContent={
              selectedLocal
                ? undefined
                : selectedCard
                  ? renderCard(selectedCard, { suppressNotice: true })
                  : undefined
            }
            technicalDisclosure={
              selectedLocal ? (
                <LocalPluginDetail plugin={selectedLocal} onAskInChat={onAskInChat} />
              ) : undefined
            }
          />
          {dialogs}
        </div>
      );
    }

    if (selectedPreset) {
      const matchedServer = matchedServerByPresetSlug.get(selectedPreset.slug) ?? null;
      const instant = isInstantInstallPreset(selectedPreset);
      const baseMeta = getPluginStoreMeta(selectedPreset.slug, {
        label: selectedPreset.shortName,
        description: selectedPreset.summary,
        developer: selectedPreset.vendor,
      });
      const meta = {
        ...baseMeta,
        instantInstall: baseMeta.instantInstall ?? instant,
        badgeText: baseMeta.badgeText ?? (instant ? "免配置" : undefined),
      };
      const connected = Boolean(matchedServer);
      const enabled = matchedServer ? matchedServer.enabled : true;
      const broken = Boolean(matchedServer?.lastProbeError);

      const selectedNotice = noticeFor(selectedPreset.slug);

      return (
        <div data-testid="plugin-detail">
          <PluginStoreDetail
            slug={selectedPreset.slug}
            meta={meta}
            enableMarketplaceDisclosure={false}
            discoveredTools={matchedServer?.tools}
            description={meta.description || selectedPreset.summary}
            connected={connected}
            enabled={enabled}
            toggling={Boolean(matchedServer && togglingRemoteId === matchedServer.id)}
            installing={installingPresetSlug === selectedPreset.slug}
            installingLabel={instant ? "正在启用…" : "正在安装…"}
            statusText={
              connected ? (broken ? "连接异常" : enabled ? "已连接" : "已停用") : undefined
            }
            statusTone={broken ? "warning" : enabled ? "success" : "neutral"}
            showEnableToggle={connected}
            primaryActionLabel={
              instant
                ? (meta.connectActionLabel ?? "一键启用")
                : (meta.connectActionLabel ?? "安装并连接")
            }
            canConnect={!connected}
            onPrimaryAction={() => {
              if (!matchedServer && instant) {
                void handleInstantInstallPreset(selectedPreset);
                return;
              }
              setPresetConnectTarget({ preset: selectedPreset, editingServer: matchedServer });
            }}
            onBack={() => setSelected(null)}
            onToggleEnabled={
              matchedServer ? (on) => void handleToggleRemoteEnabled(matchedServer, on) : undefined
            }
            onAskInChat={onAskInChat}
            notice={
              selectedNotice ? (
                <Alert
                  tone={selectedNotice.tone}
                  density="compact"
                  onDismiss={dismissNotice}
                  data-testid="plugin-detail-card-notice"
                >
                  {selectedNotice.text}
                </Alert>
              ) : undefined
            }
            defaultManagementOpen={broken}
            managementHeading={instant ? "连接管理" : "连接与凭据管理"}
            managementContent={
              matchedServer ? (
                <div className="flex flex-col gap-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2 text-body font-medium text-fg">
                      <StatusDot
                        tone={!matchedServer.enabled ? "neutral" : broken ? "warning" : "success"}
                      />
                      <span>
                        {!matchedServer.enabled
                          ? "已暂时停用"
                          : broken
                            ? instant
                              ? "最近检测连接异常，可一键重测或移除"
                              : "最近检测连接异常，建议检查密钥或重测"
                            : `连接正常 · 已就绪 ${matchedServer.toolCount} 项能力`}
                      </span>
                    </div>
                  </div>
                  {matchedServer.lastProbeError && (
                    <Alert tone="warning" density="compact">
                      {matchedServer.lastProbeError}
                    </Alert>
                  )}
                  <div className="flex flex-wrap items-center gap-2">
                    {!instant && (
                      <Button
                        variant="secondary"
                        size="sm"
                        onClick={() =>
                          setPresetConnectTarget({
                            preset: selectedPreset,
                            editingServer: matchedServer,
                          })
                        }
                      >
                        更新密钥与设置
                      </Button>
                    )}
                    <Button
                      variant="ghost"
                      size="sm"
                      loading={probingRemoteId === matchedServer.id}
                      onClick={() => void handleProbeRemoteServer(matchedServer)}
                    >
                      <RefreshCw size={13} aria-hidden="true" />
                      <span>检测连接</span>
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      className="text-danger hover:text-danger"
                      onClick={() =>
                        void handleDeleteRemoteServer(matchedServer, meta.displayName)
                      }
                    >
                      <Trash2 size={13} aria-hidden="true" />
                      <span>移除插件</span>
                    </Button>
                  </div>
                </div>
              ) : undefined
            }
            technicalDisclosure={
              <div className="flex flex-col gap-2">
                <p>
                  {instant
                    ? `由 ${meta.developer} 提供的官方公开服务，无需填写密钥，一键即可启用。`
                    : `通过 ${meta.developer} 提供的云端能力接入，凭据仅在服务端加密托管。`}
                </p>
                <a
                  href={selectedPreset.consoleUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex w-fit items-center gap-1 font-medium text-accent hover:underline"
                >
                  <span>{selectedPreset.consoleLabel}</span>
                  <ExternalLink size={12} aria-hidden="true" />
                </a>
              </div>
            }
          />
          {dialogs}
        </div>
      );
    }

    if (selectedCustomServer) {
      const meta = getPluginStoreMeta(selectedCustomServer.slug, {
        label: selectedCustomServer.name,
        developer: "自定义插件",
      });
      const broken = Boolean(selectedCustomServer.lastProbeError);

      return (
        <div data-testid="plugin-detail">
          <PluginStoreDetail
            slug={selectedCustomServer.slug}
            meta={{ ...meta, displayName: selectedCustomServer.name }}
            enableMarketplaceDisclosure={false}
            discoveredTools={selectedCustomServer.tools}
            description={
              meta.description ||
              `已接入的自定义插件，当前可用 ${selectedCustomServer.toolCount} 项能力。`
            }
            connected={true}
            enabled={selectedCustomServer.enabled}
            toggling={togglingRemoteId === selectedCustomServer.id}
            statusText={broken ? "连接异常" : selectedCustomServer.enabled ? "已连接" : "已停用"}
            statusTone={broken ? "warning" : selectedCustomServer.enabled ? "success" : "neutral"}
            showEnableToggle={true}
            onBack={() => setSelected(null)}
            onToggleEnabled={(on) => void handleToggleRemoteEnabled(selectedCustomServer, on)}
            onAskInChat={onAskInChat}
            defaultManagementOpen={broken}
            managementHeading="连接与配置"
            managementContent={
              <div className="flex flex-col gap-3">
                <div className="flex items-center gap-2 text-body font-medium text-fg">
                  <StatusDot
                    tone={
                      !selectedCustomServer.enabled ? "neutral" : broken ? "warning" : "success"
                    }
                  />
                  <span>
                    {!selectedCustomServer.enabled
                      ? "已暂时停用"
                      : broken
                        ? "最近检测连接异常"
                        : `连接正常 · 可用 ${selectedCustomServer.toolCount} 项能力`}
                  </span>
                </div>
                {selectedCustomServer.lastProbeError && (
                  <Alert tone="warning" density="compact">
                    {selectedCustomServer.lastProbeError}
                  </Alert>
                )}
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => setQuickEditingRemoteServer(selectedCustomServer)}
                  >
                    编辑连接配置
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    loading={probingRemoteId === selectedCustomServer.id}
                    onClick={() => void handleProbeRemoteServer(selectedCustomServer)}
                  >
                    <RefreshCw size={13} aria-hidden="true" />
                    <span>检测连接</span>
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="text-danger hover:text-danger"
                    onClick={() =>
                      void handleDeleteRemoteServer(
                        selectedCustomServer,
                        selectedCustomServer.name,
                      )
                    }
                  >
                    <Trash2 size={13} aria-hidden="true" />
                    <span>移除插件</span>
                  </Button>
                </div>
              </div>
            }
          />
          {dialogs}
        </div>
      );
    }

    if (selectedMarketCard) {
      const meta = getPluginStoreMeta(selectedMarketCard.slug, {
        label: selectedMarketCard.name,
        description: selectedMarketCard.description,
        developer: selectedMarketCard.official ? "官方插件" : "社区插件",
        category: selectedMarketCard.category,
        useCases: selectedMarketCard.useCases,
      });

      const selectedNotice = noticeFor(selectedMarketCard.slug);

      return (
        <div data-testid="plugin-detail">
          <PluginStoreDetail
            slug={selectedMarketCard.slug}
            meta={meta}
            description={meta.description || selectedMarketCard.description}
            connected={false}
            enabled={true}
            installing={installingMarketSlug === selectedMarketCard.slug}
            primaryActionLabel="安装并连接"
            canConnect={true}
            onPrimaryAction={() => void handleInstallMarketConnector(selectedMarketCard)}
            onBack={() => setSelected(null)}
            onAskInChat={onAskInChat}
            notice={
              selectedNotice ? (
                <Alert
                  tone={selectedNotice.tone}
                  density="compact"
                  onDismiss={dismissNotice}
                  data-testid="plugin-detail-card-notice"
                >
                  {selectedNotice.text}
                </Alert>
              ) : undefined
            }
          />
          {dialogs}
        </div>
      );
    }
  }

  // panel / settings 态详情页
  if (!isWorkspace && selected && !loading && (selectedCard || selectedLocal)) {
    const row = rowOf(selected);
    return (
      <div className="flex flex-col px-4 pb-4 pt-3" data-testid="plugin-detail">
        <PluginDetailBar
          row={row}
          busy={!preferencesKnown || toggling === selected}
          onBack={() => setSelected(null)}
          onToggle={(on) => void setEnabled(selected, row.label, on)}
        />
        {preferencesNotice}
        {!row.enabled && <DisabledNote label={row.label} />}
        {selectedLocal ? (
          <LocalPluginDetail plugin={selectedLocal} onAskInChat={onAskInChat} />
        ) : (
          selectedCard && renderCard(selectedCard)
        )}
        {dialogs}
      </div>
    );
  }

  // workspace 态主推荐流 + 「我的插件」二级视图
  if (isWorkspace) {
    const cardByKey = new Map<string, CatalogCard>(allCards.map((c) => [c.key, c]));
    const presetByKey = new Map<string, RemoteMcpPreset>(
      consumerStorePresets.map((p) => [p.slug, p]),
    );
    const customServerByKey = new Map<string, RemoteMcpServerView>(
      customRemoteServers.map((s) => [`${CUSTOM_REMOTE_KEY_PREFIX}${s.id}`, s]),
    );
    const marketCardByKey = new Map<string, MarketplaceCard>(
      discoverableMarketConnectors.map((c) => [c.slug, c]),
    );

    const storeItems: StoreHomeItem[] = [
      ...connectedCards.map((c): StoreHomeItem => {
        const row = rowOf(c.key);
        const dirEntry = directory.get(c.key);
        const rawDesc =
          dirEntry?.description ||
          (c.kind === "plugin" ? c.plugin.description : c.u.description) ||
          "";
        const meta = getPluginStoreMeta(c.key, { label: row.label, description: rawDesc });
        return {
          key: c.key,
          meta,
          label: meta.displayName,
          tagline: meta.tagline,
          description: meta.description || meta.tagline,
          searchHaystack: `${meta.displayName} ${row.label} ${c.key} ${meta.tagline} ${rawDesc} ${meta.developer}`.toLowerCase(),
          connected: true,
          enabled: row.enabled,
          enablementKnown: preferencesKnown,
          canConnect: false,
          broken: c.broken > 0,
          statusLabel: row.enabled ? row.status || "已连接" : "已停用",
          statusTone: row.enabled ? row.tone : "neutral",
          sourceKind: "store",
          canToggle: true,
        };
      }),
      ...localPlugins.map((p): StoreHomeItem => {
        const row = rowOf(p.name);
        const meta = getPluginStoreMeta(p.name, {
          label: row.label,
          description: p.description,
          developer: p.author.name,
        });
        return {
          key: p.name,
          meta,
          label: meta.displayName,
          tagline: meta.tagline,
          description: meta.description || meta.tagline,
          searchHaystack: `${meta.displayName} ${row.label} ${p.name} ${meta.tagline} ${p.description} ${meta.developer}`.toLowerCase(),
          connected: true,
          enabled: row.enabled,
          enablementKnown: preferencesKnown,
          canConnect: false,
          broken: false,
          statusLabel: row.enabled ? row.status || "可直接使用" : "已停用",
          statusTone: row.enabled ? row.tone : "neutral",
          sourceKind: "builtin",
          canToggle: true,
        };
      }),
      ...availableCards.map((c): StoreHomeItem => {
        const row = rowOf(c.key);
        const dirEntry = directory.get(c.key);
        const rawDesc =
          dirEntry?.description ||
          (c.kind === "plugin" ? c.plugin.description : c.u.description) ||
          "";
        const meta = getPluginStoreMeta(c.key, { label: row.label, description: rawDesc });
        const canConnect =
          preferencesKnown &&
          row.enabled &&
          (c.kind === "provider"
            ? (c.u.slug === "github" && Boolean(data?.providers.some((p) => p.id === "github"))) ||
              c.u.system === "v1" ||
              c.u.management.canBind
            : c.plugin.installedCurrent && c.plugin.available);
        return {
          key: c.key,
          meta,
          label: meta.displayName,
          tagline: meta.tagline,
          description: meta.description || meta.tagline,
          searchHaystack: `${meta.displayName} ${row.label} ${c.key} ${meta.tagline} ${rawDesc} ${meta.developer}`.toLowerCase(),
          connected: false,
          enabled: row.enabled,
          enablementKnown: preferencesKnown,
          canConnect,
          broken: false,
          statusLabel: row.status || "未连接",
          statusTone: row.enabled ? row.tone : "neutral",
          sourceKind: "store",
          canToggle: true,
        };
      }),
      ...consumerStorePresets.map((preset): StoreHomeItem => {
        const matched = matchedServerByPresetSlug.get(preset.slug);
        const instant = isInstantInstallPreset(preset);
        const baseMeta = getPluginStoreMeta(preset.slug, {
          label: preset.shortName,
          description: preset.summary,
          developer: preset.vendor,
        });
        const meta = {
          ...baseMeta,
          instantInstall: baseMeta.instantInstall ?? instant,
          badgeText: baseMeta.badgeText ?? (instant ? "免配置" : undefined),
        };
        const connected = Boolean(matched);
        const enabled = matched ? matched.enabled : true;
        const broken = Boolean(matched?.lastProbeError);
        return {
          key: preset.slug,
          meta,
          label: meta.displayName,
          tagline: meta.tagline,
          description: meta.description || meta.tagline,
          searchHaystack: `${meta.displayName} ${preset.name} ${preset.shortName} ${preset.slug} ${meta.tagline} ${preset.summary} ${preset.vendor} ${preset.keywords.join(" ")}`.toLowerCase(),
          connected,
          enabled,
          enablementKnown: true,
          canConnect: !connected,
          broken,
          statusLabel: connected ? (broken ? "连接异常" : enabled ? "已连接" : "已停用") : "未连接",
          statusTone: broken ? "warning" : connected && enabled ? "success" : "neutral",
          sourceKind: "store",
          canToggle: connected,
          installing: installingPresetSlug === preset.slug,
        };
      }),
      ...customRemoteServers.map((srv): StoreHomeItem => {
        const key = `${CUSTOM_REMOTE_KEY_PREFIX}${srv.id}`;
        const meta = getPluginStoreMeta(srv.slug, {
          label: srv.name,
          developer: "自定义插件",
        });
        const broken = Boolean(srv.lastProbeError);
        const desc =
          srv.tools.length > 0
            ? `已接入 ${srv.toolCount} 项能力，可在对话中直接调用`
            : meta.tagline;
        return {
          key,
          meta: { ...meta, displayName: srv.name },
          label: srv.name,
          tagline: desc,
          description: desc,
          searchHaystack: `${srv.name} ${srv.slug} ${srv.tools.map((t) => `${t.name} ${t.description ?? ""}`).join(" ")}`.toLowerCase(),
          connected: true,
          enabled: srv.enabled,
          enablementKnown: true,
          canConnect: false,
          broken,
          statusLabel: broken ? "连接异常" : srv.enabled ? "已连接" : "已停用",
          statusTone: broken ? "warning" : srv.enabled ? "success" : "neutral",
          sourceKind: "custom",
          canToggle: true,
        };
      }),
      ...discoverableMarketConnectors.map((card): StoreHomeItem => {
        const meta = getPluginStoreMeta(card.slug, {
          label: card.name,
          description: card.description,
          developer: card.official ? "官方插件" : "社区插件",
          category: card.category,
          useCases: card.useCases,
        });
        return {
          key: card.slug,
          meta,
          label: meta.displayName,
          tagline: meta.tagline,
          description: meta.description || meta.tagline,
          searchHaystack: `${meta.displayName} ${card.name} ${card.slug} ${card.description} ${card.tags.join(" ")}`.toLowerCase(),
          connected: false,
          enabled: true,
          enablementKnown: true,
          canConnect: true,
          broken: false,
          statusLabel: "可安装",
          statusTone: "neutral",
          sourceKind: "store",
          canToggle: false,
          isCommunity: !card.official,
          installing: installingMarketSlug === card.slug,
        };
      }),
    ];

    const handleStoreQuickConnect = (item: StoreHomeItem) => {
      const marketCard = marketCardByKey.get(item.key);
      if (marketCard) {
        void handleInstallMarketConnector(marketCard);
        return;
      }
      const preset = presetByKey.get(item.key);
      if (preset) {
        const matched = matchedServerByPresetSlug.get(preset.slug) ?? null;
        if (!matched && isInstantInstallPreset(preset)) {
          void handleInstantInstallPreset(preset);
          return;
        }
        setPresetConnectTarget({
          preset,
          editingServer: matched,
        });
        return;
      }
      const card = cardByKey.get(item.key);
      setSelected(item.key);
      if (!card) return;
      if (card.kind === "provider") startBind(card.u);
      else {
        setSetupRuntimeAccountId(null);
        setSetupRuntimeFor(card.plugin);
      }
    };

    const handleStoreToggleEnabled = (item: StoreHomeItem, nextEnabled: boolean) => {
      const preset = presetByKey.get(item.key);
      if (preset) {
        const matched = matchedServerByPresetSlug.get(preset.slug);
        if (matched) void handleToggleRemoteEnabled(matched, nextEnabled);
        return;
      }
      const customSrv = customServerByKey.get(item.key);
      if (customSrv) {
        void handleToggleRemoteEnabled(customSrv, nextEnabled);
        return;
      }
      void setEnabled(item.key, item.label, nextEnabled);
    };

    return (
      <div className="flex flex-col gap-5" data-testid="plugins-workspace">
        {err && (
          <Alert
            tone="danger"
            density="compact"
            action={
              data === null ? (
                <Button size="sm" variant="secondary" onClick={retry}>
                  重试
                </Button>
              ) : undefined
            }
            onDismiss={data === null ? undefined : () => setErr(null)}
          >
            {err}
          </Alert>
        )}

        {preferencesNotice}
        {degraded && !loading && (
          <Alert
            tone="info"
            density="compact"
            data-testid="connectors-degraded"
            action={
              <Button size="sm" variant="secondary" onClick={retry}>
                重试
              </Button>
            }
          >
            部分插件目录暂时读不到，已显示可用部分。
          </Alert>
        )}

        <PluginStoreHome
          items={storeItems}
          loading={loading}
          searchQuery={externalSearch ?? ""}
          installedOnly={connectedOnly}
          hideMyPluginsHeader={hideMyPluginsHeader}
          activeSection={storeSection}
          onSectionChange={setStoreSection}
          onToggleInstalledOnly={(next) => {
            if (onConnectedOnlyChange) onConnectedOnlyChange(next);
            else if (!next) onResetExternalFilters?.();
          }}
          onResetFilters={() => {
            setStoreSection("all");
            onExternalSearchChange?.("");
            if (onConnectedOnlyChange) onConnectedOnlyChange(false);
            else onResetExternalFilters?.();
          }}
          onClearSearch={() => onExternalSearchChange?.("")}
          onOpenDetail={(key) => setSelected(key)}
          onQuickConnect={handleStoreQuickConnect}
          onToggleEnabled={handleStoreToggleEnabled}
          onOpenAiAssist={() => setAiAssistMode("connect")}
          onOpenQuickMcp={openQuickMcpCreate}
          onOpenDeveloperDrawer={() => setDevDrawerOpen(true)}
          publishes={publishes}
          onPublishNew={handleOpenPublishNew}
          onEditAndResubmit={handleOpenPublishRevision}
        />

        {dialogs}
      </div>
    );
  }

  /**
   * @deprecated 仅保留给存量设置抽屉兼容模式与 `ConnectorsTab.test.tsx` 单测消费；
   * 生产路由一律经 `PluginsWorkspaceView` 以 `layout="workspace"` 渲染消费级插件商店。
   */
  return (
    <div className="flex flex-col">
      <PanelHeader
        title="插件"
        hint="连上账号、打开开关就能在对话里用；点插件进入设置（账号、权限、各项开关）。"
        action={
          onOpenMarketplace && (
            <Button size="sm" variant="ghost" onClick={onOpenMarketplace} aria-label="添加插件">
              <Store size={14} strokeWidth={1.75} aria-hidden="true" /> 添加
            </Button>
          )
        }
      />

      <div className="flex flex-col gap-3 px-4 pb-4">
        {err && (
          <Alert
            tone="danger"
            density="compact"
            action={
              data === null ? (
                <Button size="sm" variant="secondary" onClick={retry}>
                  重试
                </Button>
              ) : onOpenMarketplace ? (
                <Button size="sm" variant="secondary" onClick={onOpenMarketplace}>
                  <Store size={13} /> 添加插件
                </Button>
              ) : undefined
            }
            onDismiss={data === null ? undefined : () => setErr(null)}
          >
            {err}
          </Alert>
        )}

        {preferencesNotice}
        {degraded && !loading && (
          <Alert
            tone="info"
            density="compact"
            data-testid="connectors-degraded"
            action={
              <Button size="sm" variant="secondary" onClick={retry}>
                重试
              </Button>
            }
          >
            部分插件目录暂时读不到，已显示可用部分。
          </Alert>
        )}

        {loading ? (
          <ListSkeleton rows={3} />
        ) : (
          <>
            {connectedCards.length + localPlugins.length > 0 && (
              <ConnectorGroup
                label={grouped ? "已连接" : undefined}
                count={connectedCards.length + localPlugins.length}
              >
                {connectedCards.map((c) => renderRow(c.key))}
                {localPlugins.map((p) => renderRow(p.name))}
              </ConnectorGroup>
            )}
            {availableCards.length > 0 && (
              <ConnectorGroup
                label={grouped ? "可添加" : undefined}
                count={availableCards.length}
                className={grouped ? "mt-6" : undefined}
              >
                {availableCards.map((c) => renderRow(c.key))}
              </ConnectorGroup>
            )}
            {!err && allCards.length + localPlugins.length === 0 && (
              <div className="-mx-4">
                <EmptyState
                  icon={Plug}
                  title="还没有插件"
                  hint="连上邮箱、网盘、笔记等账号或自定义插件后，就能在对话中直接调用。"
                  action={
                    onOpenMarketplace && (
                      <Button size="sm" variant="secondary" onClick={onOpenMarketplace}>
                        <Store size={14} strokeWidth={1.75} /> 去浏览插件
                      </Button>
                    )
                  }
                />
              </div>
            )}
          </>
        )}

        <button
          type="button"
          data-testid="panel-open-developer-drawer"
          onClick={() => setDevDrawerOpen(true)}
          className="oc-surface-card oc-surface-card-hover mt-3 flex w-full items-center justify-between gap-3 rounded-2xl px-4 py-3 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <span className="flex min-w-0 items-center gap-3">
            <span className="oc-icon-badge size-9 rounded-lg" aria-hidden="true">
              <SlidersHorizontal size={16} strokeWidth={1.75} />
            </span>
            <span className="min-w-0">
              <span className="block truncate text-body font-medium text-fg">高级管理</span>
              <span className="block truncate text-caption text-muted">
                {remoteMcpServers.length > 0
                  ? `已配置 ${remoteMcpServers.length} 个自定义插件（MCP），点此管理`
                  : "管理自定义插件（MCP）、导入 OpenAPI 或查看发布记录"}
              </span>
            </span>
          </span>
          <ChevronRight size={16} className="shrink-0 text-faint" aria-hidden="true" />
        </button>
      </div>

      {dialogs}
    </div>
  );
}

/** 插件分组：可选的弱化组标题（名称 + 等宽计数徽标）+ 精雕卡片组。 */
function ConnectorGroup({
  label,
  count,
  className,
  children,
}: {
  label?: string;
  count: number;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div className={className}>
      {label && (
        <h4 className="mb-2 flex items-center gap-2 text-caption font-semibold uppercase tracking-wider text-faint">
          <span>{label}</span>
          <span className="oc-badge-craft rounded-full bg-hover px-1.5 py-0.5 text-caption font-medium tabular-nums text-muted">
            {count}
          </span>
        </h4>
      )}
      <ul className="oc-surface-card flex flex-col divide-y divide-border/60 overflow-hidden rounded-2xl px-2 py-1">
        {children}
      </ul>
    </div>
  );
}
