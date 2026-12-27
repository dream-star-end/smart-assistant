import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { PluginAiAssistMode } from "../../lib/chatCreateTemplates";
import type {
  ConnectorProvider,
  DeclarativeCatalogEntry,
  RuntimePluginCatalogEntry,
} from "../../lib/connectors";
import type { RemoteMcpServerView } from "../../lib/remoteMcpApi";
import type { RemoteMcpPreset } from "../../lib/remoteMcpPresets";
import type { MarketplaceCard, MarketplaceMyPublish } from "../../lib/types";
import { usePersonalCatalog } from "../../hooks/useCodexNative";
import { StoreSkillPlugin, reviewStorePlugin } from "./plugins/StoreSkillPlugin";
import { mergePluginStoreItems, type NativeStoreItem } from "./plugins/nativeStoreItems";
import { useScopedPublishes } from "../../hooks/useScopedPublishes";
import { Alert, Button } from "../ui";
import { ConnectorCardView } from "./connectors/ConnectorCardRenderer";
import { ConnectorCredentialDialogs } from "./connectors/ConnectorCredentialDialogs";
import {
  ConnectorPanelDetailView,
  ConnectorPanelListView,
} from "./connectors/ConnectorPanelListView";
import { ConnectorWorkspaceDetailView } from "./connectors/ConnectorWorkspaceDetailView";
import { buildStoreHomeItems } from "./connectors/buildStoreHomeItems";
import {
  CUSTOM_REMOTE_KEY_PREFIX,
  type CatalogCard,
  type ConnectorsTabProps,
  type PresetConnectTarget,
  isInstantInstallPreset,
} from "./connectors/types";
import { useConnectorAutoAuthEffects } from "./connectors/useConnectorAutoAuthEffects";
import { useConnectorsData } from "./connectors/useConnectorsData";
import {
  type PluginStoreFilterId,
  PluginStoreHome,
  type StoreHomeItem,
} from "./plugins/PluginStoreHome";

export type { ConnectorsTabProps };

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
}: ConnectorsTabProps) {
  const isWorkspace = layout === "workspace";
  const [storeSection, setStoreSection] = useState<PluginStoreFilterId | "all">("all");
  const [selected, setSelected] = useState<string | null>(null);

  // Dialog & modal UI states
  const [bindFor, setBindFor] = useState<ConnectorProvider | null>(null);
  const [bindDeclFor, setBindDeclFor] = useState<DeclarativeCatalogEntry | null>(null);
  const [setupRuntimeFor, setSetupRuntimeFor] = useState<RuntimePluginCatalogEntry | null>(null);
  const [setupRuntimeAccountId, setSetupRuntimeAccountId] = useState<string | null>(null);
  const [presetConnectTarget, setPresetConnectTarget] = useState<PresetConnectTarget | null>(null);
  const [internalAiAssistMode, setInternalAiAssistMode] = useState<PluginAiAssistMode | null>(null);
  const [internalQuickMcpOpen, setInternalQuickMcpOpen] = useState(false);
  const [quickEditingRemoteServer, setQuickEditingRemoteServer] =
    useState<RemoteMcpServerView | null>(null);
  const [internalDevDrawerOpen, setInternalDevDrawerOpen] = useState(false);
  const [internalOpenApiOpen, setInternalOpenApiOpen] = useState(false);
  const [editingRemoteServerId, setEditingRemoteServerId] = useState<string | null>(null);
  const [publishModalOpen, setPublishModalOpen] = useState(false);
  const [revisionTarget, setRevisionTarget] = useState<MarketplaceMyPublish | null>(null);

  const publishes = useScopedPublishes(auth, "connector");

  const handleLaunchRuntimeSetup = useCallback(
    (plugin: RuntimePluginCatalogEntry, relinkAccountId: string | null) => {
      setSetupRuntimeAccountId(relinkAccountId);
      setSetupRuntimeFor(plugin);
    },
    [],
  );

  const handleServerRemoved = useCallback((removedKey: string) => {
    setSelected((prev) => (prev === removedKey ? null : prev));
  }, []);

  const c = useConnectorsData({
    auth,
    isWorkspace,
    onBindV1Provider: setBindFor,
    onBindDeclarative: setBindDeclFor,
    onLaunchRuntimeSetup: handleLaunchRuntimeSetup,
    onServerRemoved: handleServerRemoved,
  });

  const effectiveAiAssistMode = aiAssistMode !== undefined ? aiAssistMode : internalAiAssistMode;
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

  const platformItems = useMemo(
    () =>
      isWorkspace
        ? buildStoreHomeItems({
            connectedCards: c.connectedCards,
            localPlugins: c.localPlugins,
            availableCards: c.availableCards,
            consumerStorePresets: c.consumerStorePresets,
            matchedServerByPresetSlug: c.matchedServerByPresetSlug,
            customRemoteServers: c.customRemoteServers,
            discoverableMarketConnectors: c.discoverableMarketConnectors,
            communityConnectorSlugs: c.communityConnectorSlugs,
            directory: c.directory,
            data: c.data,
            preferencesKnown: c.preferencesKnown,
            installingPresetSlug: c.installingPresetSlug,
            installingMarketSlug: c.installingMarketSlug,
            rowOf: c.rowOf,
          })
        : [],
    [
      isWorkspace,
      c.connectedCards,
      c.localPlugins,
      c.availableCards,
      c.consumerStorePresets,
      c.matchedServerByPresetSlug,
      c.customRemoteServers,
      c.discoverableMarketConnectors,
      c.communityConnectorSlugs,
      c.directory,
      c.data,
      c.preferencesKnown,
      c.installingPresetSlug,
      c.installingMarketSlug,
      c.rowOf,
    ],
  );

  const { catalog, changes, error: catalogError } = usePersonalCatalog(isWorkspace ? auth : null);
  const storeItems = useMemo(() => mergePluginStoreItems(platformItems, catalog?.plugins ?? []).map((item) =>
    "nativePlugin" in item && changes.busy
      ? { ...item, enablementKnown: false, installing: item.key === changes.busyKey && !item.connected }
      : item
  ), [platformItems, catalog, changes.busy, changes.busyKey]);
  const findPackage = (key: string | null) => storeItems.find(
    (item): item is NativeStoreItem => item.key === key && "nativePlugin" in item,
  );
  const selectedPackage = findPackage(selected);
  const installedCount = storeItems.filter((item) => item.connected).length;
  const epoch = auth.snapshot().epoch;
  const previousOwner = useRef({ auth, epoch });
  useEffect(() => {
    if (previousOwner.current.auth === auth && previousOwner.current.epoch === epoch) return;
    previousOwner.current = { auth, epoch };
    setSelected((key) => key?.startsWith("native:") ? null : key);
  }, [auth, epoch]);

  const selectedTarget = useMemo(() => {
    if (!selected) {
      return {
        card: undefined,
        local: undefined,
        preset: undefined,
        customServer: undefined,
        marketCard: undefined,
        hasWorkspaceDetail: false,
        hasPanelDetail: false,
      };
    }
    const card = c.allCards.find((item) => item.key === selected);
    const local = c.localPlugins.find((p) => p.name === selected);
    const preset = c.consumerStorePresets.find((p) => p.slug === selected);
    const customServer = selected.startsWith(CUSTOM_REMOTE_KEY_PREFIX)
      ? c.remoteMcpServers.find((s) => s.id === selected.slice(CUSTOM_REMOTE_KEY_PREFIX.length))
      : undefined;
    const marketCard =
      !card && !local && !preset && !customServer
        ? c.discoverableMarketConnectors.find((mc) => mc.slug === selected)
        : undefined;
    return {
      card,
      local,
      preset,
      customServer,
      marketCard,
      hasWorkspaceDetail: Boolean(card || local || preset || customServer || marketCard),
      hasPanelDetail: Boolean(card || local),
    };
  }, [
    selected,
    c.allCards,
    c.localPlugins,
    c.consumerStorePresets,
    c.remoteMcpServers,
    c.discoverableMarketConnectors,
  ]);

  // 当顶栏/移动端搜索词变化且非空时，退出详情态回到列表展示搜索结果
  const prevExternalSearchRef = useRef(externalSearch);
  useEffect(() => {
    if (externalSearch !== prevExternalSearchRef.current) {
      prevExternalSearchRef.current = externalSearch;
      if ((externalSearch ?? "").trim().length > 0) {
        setSelected(null);
      }
    }
  }, [externalSearch]);

  // 向外层工作区通知详情视图状态与我的插件计数
  const isDetailOpen = Boolean(isWorkspace && !c.loading && (selectedPackage || selectedTarget.hasWorkspaceDetail));
  useEffect(() => {
    onDetailOpenChange?.(isDetailOpen);
  }, [isDetailOpen, onDetailOpenChange]);

  useEffect(() => {
    if (!isWorkspace || c.loading) return;
    onMyPluginsCountChange?.(installedCount);
  }, [isWorkspace, c.loading, installedCount, onMyPluginsCountChange]);

  // 自动授权（深度链接与安装后自动拉起）
  useConnectorAutoAuthEffects({
    isWorkspace,
    loading: c.loading,
    completedReloadSeq: c.completedReloadSeq,
    pendingAuthAfterInstall: c.pendingAuthAfterInstall,
    setPendingAuthAfterInstall: c.setPendingAuthAfterInstall,
    autoAuthorizePluginSlug,
    onAutoAuthorizeConsumed,
    remoteServersLoaded: c.remoteServersLoaded,
    marketConnectorsLoaded: c.marketConnectorsLoaded,
    localPlugins: c.localPlugins,
    runtimeCatalog: c.runtimeCatalog,
    runtimeAccounts: c.runtimeAccounts,
    unified: c.unified,
    v1ConnsBySlug: c.v1ConnsBySlug,
    declConnsBySlug: c.declConnsBySlug,
    consumerStorePresets: c.consumerStorePresets,
    matchedServerByPresetSlug: c.matchedServerByPresetSlug,
    discoverableMarketConnectors: c.discoverableMarketConnectors,
    customRemoteServers: c.customRemoteServers,
    setSelected,
    setCardNotice: c.setCardNotice,
    setErr: c.setErr,
    startBind: c.startBind,
    onLaunchRuntimeSetup: handleLaunchRuntimeSetup,
    setPresetConnectTarget,
    toast: c.toast,
  });

  const renderCard = (card: CatalogCard, options?: { suppressNotice?: boolean }) => (
    <ConnectorCardView
      key={card.key}
      auth={auth}
      card={card}
      data={c.data}
      isWorkspace={isWorkspace}
      suppressNotice={options?.suppressNotice}
      noticeFor={c.noticeFor}
      onDismissNotice={c.dismissNotice}
      setCardNotice={c.setCardNotice}
      setErr={c.setErr}
      reload={c.reload}
      onLaunchRuntimeSetup={handleLaunchRuntimeSetup}
      onUpdateRuntimePlugin={c.updateRuntimePlugin}
      onUninstallRuntimePlugin={c.uninstallRuntimePlugin}
      onRevokeRuntimeAccount={c.revokeRuntimeAccount}
      onReauthorizeRuntimeAccount={c.reauthorizeRuntimeAccount}
      onStartBind={c.startBind}
      onBindDeclarative={setBindDeclFor}
      onOpenMarketplace={onOpenMarketplace}
      onUpdateMarketConnector={c.updateMarketConnector}
      onUninstallMarketConnector={c.uninstallMarketConnector}
      onUnbind={c.unbind}
      onRename={c.rename}
      onRelink={c.relink}
      onProbeDeclConnection={c.probeDeclConnection}
      probingDeclId={c.probingDeclId}
    />
  );

  const preferencesNotice =
    !c.loading && !c.preferencesKnown ? (
      <Alert
        tone="info"
        density="compact"
        action={
          <Button size="sm" variant="secondary" onClick={c.retry}>
            重试
          </Button>
        }
      >
        暂时读不到插件启用状态，恢复后才能修改开关。
      </Alert>
    ) : null;

  const dialogs = (
    <ConnectorCredentialDialogs
      auth={auth}
      bindFor={bindFor}
      onCloseBindFor={() => setBindFor(null)}
      bindDeclFor={bindDeclFor}
      onCloseBindDeclFor={() => setBindDeclFor(null)}
      setupRuntimeFor={setupRuntimeFor}
      setupRuntimeAccountId={setupRuntimeAccountId}
      onCloseRuntimeSetup={(shouldReload) => {
        setSetupRuntimeFor(null);
        setSetupRuntimeAccountId(null);
        if (shouldReload) c.reload();
      }}
      presetConnectTarget={presetConnectTarget}
      onClosePresetConnect={() => setPresetConnectTarget(null)}
      effectiveAiAssistMode={effectiveAiAssistMode}
      setAiAssistMode={setAiAssistMode}
      effectiveQuickMcpOpen={effectiveQuickMcpOpen}
      quickEditingRemoteServer={quickEditingRemoteServer}
      onOpenQuickMcpCreate={openQuickMcpCreate}
      onCloseQuickMcpModal={closeQuickMcpModal}
      effectiveDevDrawerOpen={effectiveDevDrawerOpen}
      setDevDrawerOpen={setDevDrawerOpen}
      remoteMcpServers={c.remoteMcpServers}
      setRemoteMcpServers={c.setRemoteMcpServers}
      upsertRemoteServer={c.upsertRemoteServer}
      remoteMcpCreateOpen={remoteMcpCreateOpen}
      effectiveOpenApiOpen={effectiveOpenApiOpen}
      onOpenApiOpenChange={(next) => {
        setInternalOpenApiOpen(next);
        onOpenApiImportOpenChange?.(next);
      }}
      editingRemoteServerId={editingRemoteServerId}
      onClearEditingRemoteServerId={() => setEditingRemoteServerId(null)}
      publishModalOpen={publishModalOpen}
      revisionTarget={revisionTarget}
      onPublishModalOpenChange={(next) => {
        setPublishModalOpen(next);
        if (!next) setRevisionTarget(null);
      }}
      onOpenPublishNew={handleOpenPublishNew}
      onOpenPublishRevision={handleOpenPublishRevision}
      onOpenApiFromPublishModal={handleOpenApiFromPublishModal}
      publishes={publishes}
      setCardNotice={c.setCardNotice}
      setErr={c.setErr}
      reload={c.reload}
      retry={c.retry}
      onAskInChat={onAskInChat}
      toast={c.toast}
      confirmEl={c.confirmEl}
    />
  );

  if (isDetailOpen && selectedPackage) {
    return (
      <>
        <StoreSkillPlugin
          auth={auth}
          item={selectedPackage}
          changes={changes}
          onAskInChat={onAskInChat}
          onBack={() => { changes.clearIssue(); setSelected(null); }}
        />
        {changes.confirmation}
        {dialogs}
      </>
    );
  }

  // workspace 态详情页
  if (isDetailOpen && selected) {
    return (
      <ConnectorWorkspaceDetailView
        selected={selected}
        selectedCard={selectedTarget.card}
        selectedLocal={selectedTarget.local}
        selectedPreset={selectedTarget.preset}
        selectedCustomServer={selectedTarget.customServer}
        selectedMarketCard={selectedTarget.marketCard}
        matchedServerByPresetSlug={c.matchedServerByPresetSlug}
        directory={c.directory}
        data={c.data}
        preferencesKnown={c.preferencesKnown}
        preferencesNotice={preferencesNotice}
        toggling={c.toggling}
        togglingRemoteId={c.togglingRemoteId}
        probingRemoteId={c.probingRemoteId}
        installingPresetSlug={c.installingPresetSlug}
        installingMarketSlug={c.installingMarketSlug}
        rowOf={c.rowOf}
        noticeFor={c.noticeFor}
        onDismissNotice={c.dismissNotice}
        renderCard={renderCard}
        onBack={() => setSelected(null)}
        onSetEnabled={(key, label, on) => void c.setEnabled(key, label, on)}
        onStartBind={c.startBind}
        onLaunchRuntimeSetup={(plugin) => handleLaunchRuntimeSetup(plugin, null)}
        onInstantInstallPreset={(preset) => void c.handleInstantInstallPreset(preset)}
        onOpenPresetConnect={setPresetConnectTarget}
        onToggleRemoteEnabled={(srv, on) => void c.handleToggleRemoteEnabled(srv, on)}
        onProbeRemoteServer={(srv) => void c.handleProbeRemoteServer(srv)}
        onDeleteRemoteServer={(srv, label) => void c.handleDeleteRemoteServer(srv, label)}
        onEditCustomServer={setQuickEditingRemoteServer}
        onInstallMarketConnector={(card) => void c.handleInstallMarketConnector(card)}
        onAskInChat={onAskInChat}
        dialogs={dialogs}
      />
    );
  }

  // panel / settings 态详情页
  if (!isWorkspace && selected && !c.loading && selectedTarget.hasPanelDetail) {
    const row = c.rowOf(selected);
    return (
      <ConnectorPanelDetailView
        selected={selected}
        selectedCard={selectedTarget.card}
        selectedLocal={selectedTarget.local}
        row={row}
        preferencesKnown={c.preferencesKnown}
        preferencesNotice={preferencesNotice}
        toggling={c.toggling}
        onBack={() => setSelected(null)}
        onToggleEnabled={(on) => void c.setEnabled(selected, row.label, on)}
        renderCard={(card) => renderCard(card)}
        onAskInChat={onAskInChat}
        dialogs={dialogs}
      />
    );
  }

  // workspace 态主推荐流 + 「我的插件」二级视图
  if (isWorkspace) {
    const cardByKey = new Map<string, CatalogCard>(c.allCards.map((item) => [item.key, item]));
    const presetByKey = new Map<string, RemoteMcpPreset>(
      c.consumerStorePresets.map((p) => [p.slug, p]),
    );
    const customServerByKey = new Map<string, RemoteMcpServerView>(
      c.customRemoteServers.map((s) => [`${CUSTOM_REMOTE_KEY_PREFIX}${s.id}`, s]),
    );
    const marketCardByKey = new Map<string, MarketplaceCard>(
      c.discoverableMarketConnectors.map((card) => [card.slug, card]),
    );

    const handleStoreQuickConnect = (item: StoreHomeItem) => {
      const pkg = findPackage(item.key);
      if (pkg) {
        reviewStorePlugin(auth, pkg, changes, "install");
        return;
      }
      const marketCard = marketCardByKey.get(item.key);
      if (marketCard) {
        void c.handleInstallMarketConnector(marketCard);
        return;
      }
      const preset = presetByKey.get(item.key);
      if (preset) {
        const matched = c.matchedServerByPresetSlug.get(preset.slug) ?? null;
        if (!matched && isInstantInstallPreset(preset)) {
          void c.handleInstantInstallPreset(preset);
          return;
        }
        setPresetConnectTarget({ preset, editingServer: matched });
        return;
      }
      const card = cardByKey.get(item.key);
      setSelected(item.key);
      if (!card) return;
      if (card.kind === "provider") c.startBind(card.u);
      else handleLaunchRuntimeSetup(card.plugin, null);
    };

    const handleStoreToggleEnabled = (item: StoreHomeItem, nextEnabled: boolean) => {
      const pkg = findPackage(item.key);
      if (pkg) {
        reviewStorePlugin(auth, pkg, changes, nextEnabled ? "enable" : "disable");
        return;
      }
      const preset = presetByKey.get(item.key);
      if (preset) {
        const matched = c.matchedServerByPresetSlug.get(preset.slug);
        if (matched) void c.handleToggleRemoteEnabled(matched, nextEnabled);
        return;
      }
      const customSrv = customServerByKey.get(item.key);
      if (customSrv) {
        void c.handleToggleRemoteEnabled(customSrv, nextEnabled);
        return;
      }
      void c.setEnabled(item.key, item.label, nextEnabled);
    };

    return (
      <div className="flex flex-col gap-5" data-testid="plugins-workspace">
        {c.err && (
          <Alert
            tone="danger"
            density="compact"
            action={
              c.data === null ? (
                <Button size="sm" variant="secondary" onClick={c.retry}>
                  重试
                </Button>
              ) : undefined
            }
            onDismiss={c.data === null ? undefined : () => c.setErr(null)}
          >
            {c.err}
          </Alert>
        )}

        {preferencesNotice}
        {c.degraded && !c.loading && (
          <Alert
            tone="info"
            density="compact"
            data-testid="connectors-degraded"
            action={
              <Button size="sm" variant="secondary" onClick={c.retry}>
                重试
              </Button>
            }
          >
            部分插件目录暂时读不到，已显示可用部分。
          </Alert>
        )}

        {(changes.issue || catalogError) && (
          <Alert tone="warning" density="compact" action={
            <Button size="sm" onClick={changes.refresh} disabled={changes.busy}>刷新</Button>
          }>{changes.issue || catalogError}</Alert>
        )}
        {changes.confirmation}
        <PluginStoreHome
          items={storeItems}
          loading={c.loading}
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

  return (
    <ConnectorPanelListView
      data={c.data}
      loading={c.loading}
      err={c.err}
      onDismissErr={() => c.setErr(null)}
      degraded={c.degraded}
      preferencesKnown={c.preferencesKnown}
      preferencesNotice={preferencesNotice}
      toggling={c.toggling}
      allCards={c.allCards}
      connectedCards={c.connectedCards}
      availableCards={c.availableCards}
      localPlugins={c.localPlugins}
      grouped={c.grouped}
      remoteMcpServers={c.remoteMcpServers}
      rowOf={c.rowOf}
      onRetry={c.retry}
      onSelect={setSelected}
      onStartBind={c.startBind}
      onLaunchRuntimeSetup={(plugin) => handleLaunchRuntimeSetup(plugin, null)}
      onSetEnabled={(key, label, on) => void c.setEnabled(key, label, on)}
      onOpenMarketplace={onOpenMarketplace}
      onOpenDeveloperDrawer={() => setDevDrawerOpen(true)}
      dialogs={dialogs}
    />
  );
}
