import { ChevronRight, Plug, SlidersHorizontal, Store } from "lucide-react";
import type { ReactNode } from "react";
import type {
  ConnectorsResponse,
  LocalPlugin,
  RuntimePluginCatalogEntry,
} from "../../../lib/connectors";
import type { UnifiedProvider } from "../../../lib/pluginDirectory";
import type { RemoteMcpServerView } from "../../../lib/remoteMcpApi";
import { Alert, Button, EmptyState, ListSkeleton, PanelHeader } from "../../ui";
import {
  DisabledNote,
  LocalPluginDetail,
  PluginDetailBar,
  PluginRow,
  type PluginRowModel,
} from "../plugins/PluginList";
import type { CatalogCard } from "./types";

export interface ConnectorPanelDetailViewProps {
  selected: string;
  selectedCard?: CatalogCard;
  selectedLocal?: LocalPlugin;
  row: PluginRowModel;
  preferencesKnown: boolean;
  preferencesNotice: ReactNode;
  toggling: string | null;
  onBack: () => void;
  onToggleEnabled: (enabled: boolean) => void;
  renderCard: (card: CatalogCard) => ReactNode;
  onAskInChat?: (text: string) => void;
  dialogs: ReactNode;
}

/** panel / settings 态详情页（兼容设置抽屉模式）。 */
export function ConnectorPanelDetailView({
  selected,
  selectedCard,
  selectedLocal,
  row,
  preferencesKnown,
  preferencesNotice,
  toggling,
  onBack,
  onToggleEnabled,
  renderCard,
  onAskInChat,
  dialogs,
}: ConnectorPanelDetailViewProps) {
  return (
    <div className="flex flex-col px-4 pb-4 pt-3" data-testid="plugin-detail">
      <PluginDetailBar
        row={row}
        busy={!preferencesKnown || toggling === selected}
        onBack={onBack}
        onToggle={onToggleEnabled}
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

export interface ConnectorPanelListViewProps {
  data: ConnectorsResponse | null;
  loading: boolean;
  err: string | null;
  onDismissErr: () => void;
  degraded: boolean;
  preferencesKnown: boolean;
  preferencesNotice: ReactNode;
  toggling: string | null;
  allCards: readonly CatalogCard[];
  connectedCards: readonly CatalogCard[];
  availableCards: readonly CatalogCard[];
  localPlugins: readonly LocalPlugin[];
  grouped: boolean;
  remoteMcpServers: readonly RemoteMcpServerView[];
  rowOf: (key: string) => PluginRowModel;
  onRetry: () => void;
  onSelect: (key: string) => void;
  onStartBind: (u: UnifiedProvider) => void;
  onLaunchRuntimeSetup: (plugin: RuntimePluginCatalogEntry) => void;
  onSetEnabled: (key: string, label: string, enabled: boolean) => void;
  onOpenMarketplace?: () => void;
  onOpenDeveloperDrawer: () => void;
  dialogs: ReactNode;
}

/**
 * panel / settings 态已连接与可添加列表视图（保留给设置抽屉兼容模式与单测）。
 */
export function ConnectorPanelListView({
  data,
  loading,
  err,
  onDismissErr,
  degraded,
  preferencesKnown,
  preferencesNotice,
  toggling,
  allCards,
  connectedCards,
  availableCards,
  localPlugins,
  grouped,
  remoteMcpServers,
  rowOf,
  onRetry,
  onSelect,
  onStartBind,
  onLaunchRuntimeSetup,
  onSetEnabled,
  onOpenMarketplace,
  onOpenDeveloperDrawer,
  dialogs,
}: ConnectorPanelListViewProps) {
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
        onOpen={() => onSelect(key)}
        onConnect={
          canConnect
            ? () => {
                onSelect(key);
                if (card.kind === "provider") onStartBind(card.u);
                else onLaunchRuntimeSetup(card.plugin);
              }
            : undefined
        }
        onToggle={(on) => onSetEnabled(key, row.label, on)}
      />
    );
  };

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
                <Button size="sm" variant="secondary" onClick={onRetry}>
                  重试
                </Button>
              ) : onOpenMarketplace ? (
                <Button size="sm" variant="secondary" onClick={onOpenMarketplace}>
                  <Store size={13} /> 添加插件
                </Button>
              ) : undefined
            }
            onDismiss={data === null ? undefined : onDismissErr}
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
              <Button size="sm" variant="secondary" onClick={onRetry}>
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
          onClick={onOpenDeveloperDrawer}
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
