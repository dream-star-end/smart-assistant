import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { notifyActivePluginsChanged } from "../../../hooks/useActivePluginsList";
import { api } from "../../../lib/api";
import { MARKETPLACE_PAGE_SIZE, fetchAllMarketplaceCatalog } from "../../../lib/marketplace";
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
  connectorErrorText,
  disabledPluginsOf,
  enabledPluginsOf,
  isPublicAuthMode,
  resolveConnectionTokenStatus,
} from "../../../lib/connectors";
import { declarativeConnectorsApi } from "../../../lib/connectorsDeclarativeApi";
import { managedPluginProvider } from "../../../lib/managedPluginProviders";
import {
  type UnifiedProvider,
  buildPluginDirectory,
  pluginAccountState,
  unifyProviders,
} from "../../../lib/pluginDirectory";
import { loadPluginManagement } from "../../../lib/pluginManagementLoader";
import {
  getConsumerStorePresets,
  getPluginStoreMeta,
} from "../../../lib/pluginStoreCatalog";
import type { RemoteMcpServerView } from "../../../lib/remoteMcpApi";
import { findMatchingServerForPreset } from "../../../lib/remoteMcpPresets";
import type { AuthSession, MarketplaceCard } from "../../../lib/types";
import { useConfirm, useToast } from "../../ui";
import type { PluginRowModel } from "../plugins/PluginList";
import { type CardNotice, type UnifiedConnection, errText } from "../plugins/shared";
import type {
  CatalogCard,
  PendingAuthAfterInstall,
  PluginCatalogCard,
  ProviderCatalogCard,
} from "./types";
import { useRemoteMcpActions } from "./useRemoteMcpActions";

export interface UseConnectorsDataParams {
  auth: AuthSession;
  isWorkspace: boolean;
  onBindV1Provider: (provider: ConnectorProvider) => void;
  onBindDeclarative: (entry: DeclarativeCatalogEntry) => void;
  onLaunchRuntimeSetup: (plugin: RuntimePluginCatalogEntry, relinkAccountId: string | null) => void;
  onServerRemoved: (removedKey: string) => void;
}

/**
 * 连接器与插件核心数据/操作 Hook：
 * 承载统一目录加载、启停偏好、声明式/v1/运行时连接器操作与社区插件安装状态。
 */
export function useConnectorsData({
  auth,
  isWorkspace,
  onBindV1Provider,
  onBindDeclarative,
  onLaunchRuntimeSetup,
  onServerRemoved,
}: UseConnectorsDataParams) {
  const [confirm, confirmEl] = useConfirm();
  const toast = useToast();

  const [marketConnectors, setMarketConnectors] = useState<MarketplaceCard[]>([]);
  const [marketConnectorsLoaded, setMarketConnectorsLoaded] = useState(
    () => !isWorkspace || typeof api.searchMarketplace !== "function",
  );
  const [installingMarketSlug, setInstallingMarketSlug] = useState<string | null>(null);
  const [pendingAuthAfterInstall, setPendingAuthAfterInstall] =
    useState<PendingAuthAfterInstall | null>(null);
  const reloadSeqRef = useRef(0);
  const [completedReloadSeq, setCompletedReloadSeq] = useState(0);

  const [probingDeclId, setProbingDeclId] = useState<string | null>(null);
  const [data, setData] = useState<ConnectorsResponse | null>(null);
  const [declConnections, setDeclConnections] = useState<DeclarativeConnection[]>([]);
  const [management, setManagement] = useState<DeclarativeManagementConnector[]>([]);
  const [runtimeCatalog, setRuntimeCatalog] = useState<RuntimePluginCatalogEntry[]>([]);
  const [runtimeAccounts, setRuntimeAccounts] = useState<RuntimePluginAccount[]>([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [degraded, setDegraded] = useState(false);
  const [preferencesKnown, setPreferencesKnown] = useState(false);
  const [cardNotice, setCardNotice] = useState<CardNotice | null>(null);

  const [localPlugins, setLocalPlugins] = useState<LocalPlugin[]>([]);
  const [storedDisabled, setStoredDisabled] = useState<ReadonlySet<string>>(new Set());
  const [optedIn, setOptedIn] = useState<ReadonlySet<string>>(new Set());
  const [toggling, setToggling] = useState<string | null>(null);

  const remoteMcp = useRemoteMcpActions({
    auth,
    confirm,
    toast,
    onServerRemoved,
  });

  const disabled = useMemo(() => {
    const out = new Set(storedDisabled);
    for (const p of localPlugins) {
      if (p.defaultEnabled === false && !optedIn.has(p.name)) out.add(p.name);
    }
    return out;
  }, [storedDisabled, optedIn, localPlugins]);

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

  const retry = useCallback(() => {
    setLoading(true);
    reload();
  }, [reload]);

  useEffect(() => reload(), [reload]);

  // workspace 态自动分页拉取全部市场社区 connector，并入统一发现流
  useEffect(() => {
    if (!isWorkspace || typeof api.searchMarketplace !== "function") {
      setMarketConnectorsLoaded(true);
      return;
    }
    let alive = true;
    setMarketConnectorsLoaded(false);
    fetchAllMarketplaceCatalog(
      (offset, limit) => Promise.resolve(api.searchMarketplace(auth, "", "connector", limit, offset)),
      { pageSize: MARKETPLACE_PAGE_SIZE },
    )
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

  const unified = useMemo<UnifiedProvider[]>(
    () => unifyProviders(data?.providers ?? [], management),
    [data, management],
  );

  const v1ConnsBySlug = useMemo(() => {
    const m = new Map<string, UnifiedConnection[]>();
    for (const c of data?.connections ?? []) {
      const list = m.get(c.provider) ?? [];
      list.push({ ...c, system: "v1" });
      m.set(c.provider, list);
    }
    return m;
  }, [data]);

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
            setCardNotice({
              slug: u.slug,
              tone: "danger",
              text: errText(e, "发起 GitHub 授权失败"),
            }),
          );
        return;
      }
      if (u.system === "declarative") {
        if (u.management.canBind && u.decl) onBindDeclarative(u.decl);
        return;
      }
      onBindV1Provider(u.v1);
    },
    [auth, data, onBindDeclarative, onBindV1Provider],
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
        if (u.system === "declarative" && u.management.canBind && u.decl) onBindDeclarative(u.decl);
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
    [data, onBindDeclarative, startBind],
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
        onLaunchRuntimeSetup(plugin, account.id);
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
        onLaunchRuntimeSetup(plugin, account.id);
        return;
      }
      try {
        await api.revokePluginAccount(auth, account.id);
        onLaunchRuntimeSetup(plugin, null);
        reload();
      } catch (e) {
        setCardNotice({
          slug: plugin.slug,
          tone: "danger",
          text: errText(e, "重新授权失败，请稍后重试"),
        });
      }
    },
    [auth, confirm, onLaunchRuntimeSetup, reload],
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

  const setEnabled = useCallback(
    async (key: string, label: string, enabled: boolean) => {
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
    },
    [auth, localPlugins, optedIn, preferencesKnown, storedDisabled, toast],
  );

  const pluginCards = useMemo<PluginCatalogCard[]>(
    () =>
      runtimeCatalog.map((plugin) => {
        const accounts = runtimeAccounts.filter((account) => account.provider === plugin.slug);
        return {
          kind: "plugin",
          key: plugin.slug,
          plugin,
          accounts,
          connected: accounts.length > 0,
          broken: accounts.filter((account) => pluginAccountState(account, plugin).tone !== "success")
            .length,
        };
      }),
    [runtimeCatalog, runtimeAccounts],
  );

  const providerCards = useMemo<ProviderCatalogCard[]>(
    () =>
      unified.map((u) => {
        const connections =
          u.system === "declarative"
            ? [...(declConnsBySlug.get(u.slug) ?? []), ...(v1ConnsBySlug.get(u.slug) ?? [])]
            : (v1ConnsBySlug.get(u.slug) ?? []);
        const broken = connections.filter((c) => c.status === "error").length;
        const tokenWarnings = connections.filter(
          (c) => c.status !== "error" && connectionHasTokenWarning(c),
        ).length;
        return {
          kind: "provider",
          key: u.slug,
          u,
          connections,
          connected: connections.length > 0,
          broken: broken + tokenWarnings,
          errorCount: broken,
          tokenWarnings,
        };
      }),
    [declConnsBySlug, unified, v1ConnsBySlug],
  );

  const allCards = useMemo<CatalogCard[]>(
    () => [...pluginCards, ...providerCards],
    [pluginCards, providerCards],
  );
  const connectedCards = useMemo(
    () => allCards.filter((c) => c.connected).sort((a, b) => b.broken - a.broken),
    [allCards],
  );
  const availableCards = useMemo(() => allCards.filter((c) => !c.connected), [allCards]);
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

  const rowOf = useCallback(
    (key: string): PluginRowModel => {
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
    },
    [directory, disabled, localPlugins, preferencesKnown, providerCards],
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

  const discoverableMarketConnectors = useMemo(
    () =>
      marketConnectors.filter(
        (card) => !existingPluginSlugSet.has(card.slug) && !presetSlugSet.has(card.slug),
      ),
    [existingPluginSlugSet, marketConnectors, presetSlugSet],
  );

  const communityConnectorSlugs = useMemo(
    () =>
      new Set(
        marketConnectors.filter((card) => !card.official).map((card) => card.slug),
      ),
    [marketConnectors],
  );

  const matchedServerByPresetSlug = useMemo(() => {
    const map = new Map<string, RemoteMcpServerView>();
    for (const preset of consumerStorePresets) {
      const matched = findMatchingServerForPreset(preset, remoteMcp.remoteMcpServers);
      if (matched) map.set(preset.slug, matched);
    }
    return map;
  }, [consumerStorePresets, remoteMcp.remoteMcpServers]);

  const customRemoteServers = useMemo(() => {
    const matchedIds = new Set(Array.from(matchedServerByPresetSlug.values()).map((s) => s.id));
    return remoteMcp.remoteMcpServers.filter((srv) => !matchedIds.has(srv.id));
  }, [matchedServerByPresetSlug, remoteMcp.remoteMcpServers]);

  const myPluginsCount =
    connectedCards.length +
    localPlugins.length +
    matchedServerByPresetSlug.size +
    customRemoteServers.length;

  return {
    toast,
    confirmEl,
    data,
    runtimeCatalog,
    runtimeAccounts,
    localPlugins,
    loading,
    err,
    setErr,
    degraded,
    preferencesKnown,
    cardNotice,
    setCardNotice,
    noticeFor,
    dismissNotice,
    reload,
    retry,
    toggling,
    probingDeclId,
    installingMarketSlug,
    marketConnectorsLoaded,
    pendingAuthAfterInstall,
    setPendingAuthAfterInstall,
    completedReloadSeq,
    unified,
    v1ConnsBySlug,
    declConnsBySlug,
    allCards,
    connectedCards,
    availableCards,
    grouped,
    directory,
    rowOf,
    consumerStorePresets,
    discoverableMarketConnectors,
    communityConnectorSlugs,
    matchedServerByPresetSlug,
    customRemoteServers,
    myPluginsCount,
    startBind,
    unbind,
    relink,
    rename,
    probeDeclConnection,
    updateMarketConnector,
    uninstallMarketConnector,
    revokeRuntimeAccount,
    reauthorizeRuntimeAccount,
    updateRuntimePlugin,
    uninstallRuntimePlugin,
    setEnabled,
    handleInstallMarketConnector,
    ...remoteMcp,
  };
}
