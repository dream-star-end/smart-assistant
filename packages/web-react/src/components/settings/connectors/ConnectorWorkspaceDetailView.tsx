import { ExternalLink, RefreshCw, Trash2 } from "lucide-react";
import type { ReactNode } from "react";
import {
  type ConnectorsResponse,
  type LocalPlugin,
  type RuntimePluginCatalogEntry,
  isOauthAuthMode,
  isPublicAuthMode,
} from "../../../lib/connectors";
import type { PluginEntry, UnifiedProvider } from "../../../lib/pluginDirectory";
import { getPluginStoreMeta } from "../../../lib/pluginStoreCatalog";
import type { RemoteMcpServerView } from "../../../lib/remoteMcpApi";
import type { RemoteMcpPreset } from "../../../lib/remoteMcpPresets";
import type { MarketplaceCard } from "../../../lib/types";
import { Alert, Button, StatusDot } from "../../ui";
import { DisabledNote, LocalPluginDetail, type PluginRowModel } from "../plugins/PluginList";
import { PluginStoreDetail } from "../plugins/PluginStoreDetail";
import { type CardNotice, probeErrorText } from "../plugins/shared";
import {
  type CatalogCard,
  type PresetConnectTarget,
  isInstantInstallPreset,
} from "./types";

export interface ConnectorWorkspaceDetailViewProps {
  selected: string;
  selectedCard?: CatalogCard;
  selectedLocal?: LocalPlugin;
  selectedPreset?: RemoteMcpPreset;
  selectedCustomServer?: RemoteMcpServerView;
  selectedMarketCard?: MarketplaceCard;
  matchedServerByPresetSlug: ReadonlyMap<string, RemoteMcpServerView>;
  directory: ReadonlyMap<string, PluginEntry>;
  data: ConnectorsResponse | null;
  preferencesKnown: boolean;
  preferencesNotice: ReactNode;
  toggling: string | null;
  togglingRemoteId: string | null;
  probingRemoteId: string | null;
  installingPresetSlug: string | null;
  installingMarketSlug: string | null;
  rowOf: (key: string) => PluginRowModel;
  noticeFor: (slug: string) => CardNotice | null;
  onDismissNotice: () => void;
  renderCard: (card: CatalogCard, options?: { suppressNotice?: boolean }) => ReactNode;
  onBack: () => void;
  onSetEnabled: (key: string, label: string, enabled: boolean) => void;
  onStartBind: (u: UnifiedProvider) => void;
  onLaunchRuntimeSetup: (plugin: RuntimePluginCatalogEntry) => void;
  onInstantInstallPreset: (preset: RemoteMcpPreset) => void;
  onOpenPresetConnect: (target: PresetConnectTarget) => void;
  onToggleRemoteEnabled: (srv: RemoteMcpServerView, enabled: boolean) => void;
  onProbeRemoteServer: (srv: RemoteMcpServerView) => void;
  onDeleteRemoteServer: (srv: RemoteMcpServerView, displayName: string) => void;
  onEditCustomServer: (srv: RemoteMcpServerView) => void;
  onInstallMarketConnector: (card: MarketplaceCard) => void;
  onAskInChat?: (text: string) => void;
  dialogs: ReactNode;
}

function MarketCardDetailView({
  card,
  installingMarketSlug,
  selectedNotice,
  onDismissNotice,
  onInstallMarketConnector,
  onBack,
  onAskInChat,
  dialogs,
}: {
  card: MarketplaceCard;
  installingMarketSlug: string | null;
  selectedNotice: CardNotice | null;
  onDismissNotice: () => void;
  onInstallMarketConnector: (card: MarketplaceCard) => void;
  onBack: () => void;
  onAskInChat?: (text: string) => void;
  dialogs: ReactNode;
}) {
  const meta = getPluginStoreMeta(card.slug, {
    label: card.name,
    description: card.description,
    developer: card.official ? "官方插件" : "社区插件",
    category: card.category,
    useCases: card.useCases,
  });

  return (
    <div data-testid="plugin-detail">
      <PluginStoreDetail
        slug={card.slug}
        meta={meta}
        description={meta.description || card.description}
        connected={false}
        enabled={true}
        installing={installingMarketSlug === card.slug}
        primaryActionLabel="安装并连接"
        canConnect={true}
        onPrimaryAction={() => onInstallMarketConnector(card)}
        onBack={onBack}
        onAskInChat={onAskInChat}
        notice={
          selectedNotice ? (
            <Alert
              tone={selectedNotice.tone}
              density="compact"
              onDismiss={onDismissNotice}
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

/** workspace 态详情子面板：统一承载内置/运行时/声明式插件、精选预设 MCP、自定义 MCP 与社区市场插件详情。 */
export function ConnectorWorkspaceDetailView({
  selected,
  selectedCard,
  selectedLocal,
  selectedPreset,
  selectedCustomServer,
  selectedMarketCard,
  matchedServerByPresetSlug,
  directory,
  data,
  preferencesKnown,
  preferencesNotice,
  toggling,
  togglingRemoteId,
  probingRemoteId,
  installingPresetSlug,
  installingMarketSlug,
  rowOf,
  noticeFor,
  onDismissNotice,
  renderCard,
  onBack,
  onSetEnabled,
  onStartBind,
  onLaunchRuntimeSetup,
  onInstantInstallPreset,
  onOpenPresetConnect,
  onToggleRemoteEnabled,
  onProbeRemoteServer,
  onDeleteRemoteServer,
  onEditCustomServer,
  onInstallMarketConnector,
  onAskInChat,
  dialogs,
}: ConnectorWorkspaceDetailViewProps) {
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
              mention: baseMeta.serviceName || baseMeta.displayName || selectedLocal.displayName,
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
      if (!row.enabled) {
        onSetEnabled(selected, meta.displayName, true);
        return;
      }
      if (!selectedCard) return;
      if (selectedCard.kind === "provider") onStartBind(selectedCard.u);
      else onLaunchRuntimeSetup(selectedCard.plugin);
    };

    const effectiveCanConnect = !row.enabled ? preferencesKnown : canConnect;
    const effectivePrimaryActionLabel = !row.enabled ? "重新启用插件" : primaryActionLabel;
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
          primaryActionLabel={effectivePrimaryActionLabel}
          canConnect={effectiveCanConnect}
          onPrimaryAction={effectiveCanConnect ? handleDetailPrimaryAction : undefined}
          onBack={onBack}
          onToggleEnabled={(on) => onSetEnabled(selected, meta.displayName, on)}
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
                    onDismiss={onDismissNotice}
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
          statusText={connected ? (broken ? "连接异常" : enabled ? "已连接" : "已停用") : undefined}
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
              onInstantInstallPreset(selectedPreset);
              return;
            }
            onOpenPresetConnect({ preset: selectedPreset, editingServer: matchedServer });
          }}
          onBack={onBack}
          onToggleEnabled={
            matchedServer ? (on) => onToggleRemoteEnabled(matchedServer, on) : undefined
          }
          onAskInChat={onAskInChat}
          notice={
            selectedNotice ? (
              <Alert
                tone={selectedNotice.tone}
                density="compact"
                onDismiss={onDismissNotice}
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
                    {probeErrorText(matchedServer.lastProbeError)}
                  </Alert>
                )}
                <div className="flex flex-wrap items-center gap-2">
                  {!instant && (
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() =>
                        onOpenPresetConnect({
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
                    onClick={() => onProbeRemoteServer(matchedServer)}
                  >
                    <RefreshCw size={13} aria-hidden="true" />
                    <span>检测连接</span>
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="text-danger hover:text-danger"
                    onClick={() => onDeleteRemoteServer(matchedServer, meta.displayName)}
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
          onBack={onBack}
          onToggleEnabled={(on) => onToggleRemoteEnabled(selectedCustomServer, on)}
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
                  {probeErrorText(selectedCustomServer.lastProbeError)}
                </Alert>
              )}
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => onEditCustomServer(selectedCustomServer)}
                >
                  编辑连接配置
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  loading={probingRemoteId === selectedCustomServer.id}
                  onClick={() => onProbeRemoteServer(selectedCustomServer)}
                >
                  <RefreshCw size={13} aria-hidden="true" />
                  <span>检测连接</span>
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  className="text-danger hover:text-danger"
                  onClick={() =>
                    onDeleteRemoteServer(selectedCustomServer, selectedCustomServer.name)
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
    return (
      <MarketCardDetailView
        card={selectedMarketCard}
        installingMarketSlug={installingMarketSlug}
        selectedNotice={noticeFor(selectedMarketCard.slug)}
        onDismissNotice={onDismissNotice}
        onInstallMarketConnector={onInstallMarketConnector}
        onBack={onBack}
        onAskInChat={onAskInChat}
        dialogs={dialogs}
      />
    );
  }

  return null;
}
