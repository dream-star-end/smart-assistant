import {
  type ConnectorsResponse,
  type DeclarativeCatalogEntry,
  type DeclarativeManagementConnector,
  type RuntimePluginAccount,
  type RuntimePluginCatalogEntry,
  connectorCapabilityLabel,
  declarativeCapabilityLabel,
} from "../../../lib/connectors";
import type { UnifiedProvider } from "../../../lib/pluginDirectory";
import type { AuthSession } from "../../../lib/types";
import { ProviderCard } from "../plugins/ProviderCard";
import { RuntimePluginCard } from "../plugins/RuntimePluginCard";
import { type CardNotice, type UnifiedConnection, errText } from "../plugins/shared";
import type { CatalogCard } from "./types";

export interface ConnectorCardRendererProps {
  auth: AuthSession;
  card: CatalogCard;
  data: ConnectorsResponse | null;
  isWorkspace: boolean;
  suppressNotice?: boolean;
  noticeFor: (slug: string) => CardNotice | null;
  onDismissNotice: () => void;
  setCardNotice: (notice: CardNotice | null) => void;
  setErr: (err: string | null) => void;
  reload: () => void;
  onLaunchRuntimeSetup: (plugin: RuntimePluginCatalogEntry, relinkAccountId: string | null) => void;
  onUpdateRuntimePlugin: (plugin: RuntimePluginCatalogEntry, accountCount: number) => Promise<void>;
  onUninstallRuntimePlugin: (
    plugin: RuntimePluginCatalogEntry,
    accountCount: number,
  ) => Promise<void>;
  onRevokeRuntimeAccount: (account: RuntimePluginAccount) => Promise<void>;
  onReauthorizeRuntimeAccount: (
    account: RuntimePluginAccount,
    plugin: RuntimePluginCatalogEntry,
  ) => Promise<void>;
  onStartBind: (u: UnifiedProvider) => void;
  onBindDeclarative: (entry: DeclarativeCatalogEntry) => void;
  onOpenMarketplace?: () => void;
  onUpdateMarketConnector: (c: DeclarativeManagementConnector) => Promise<void>;
  onUninstallMarketConnector: (c: DeclarativeManagementConnector) => Promise<void>;
  onUnbind: (conn: UnifiedConnection) => Promise<void>;
  onRename: (conn: UnifiedConnection, displayName: string) => Promise<void>;
  onRelink: (u: UnifiedProvider, conn: UnifiedConnection) => void;
  onProbeDeclConnection: (conn: UnifiedConnection) => Promise<void>;
  probingDeclId: string | null;
}

/** 声明式连接器卡片与运行时插件卡片统一渲染子面板。 */
export function ConnectorCardView({
  auth,
  card,
  data,
  isWorkspace,
  suppressNotice,
  noticeFor,
  onDismissNotice,
  setCardNotice,
  setErr,
  reload,
  onLaunchRuntimeSetup,
  onUpdateRuntimePlugin,
  onUninstallRuntimePlugin,
  onRevokeRuntimeAccount,
  onReauthorizeRuntimeAccount,
  onStartBind,
  onBindDeclarative,
  onOpenMarketplace,
  onUpdateMarketConnector,
  onUninstallMarketConnector,
  onUnbind,
  onRename,
  onRelink,
  onProbeDeclConnection,
  probingDeclId,
}: ConnectorCardRendererProps) {
  if (card.kind === "plugin") {
    return (
      <RuntimePluginCard
        auth={auth}
        plugin={card.plugin}
        accounts={card.accounts}
        notice={suppressNotice ? null : noticeFor(card.plugin.slug)}
        onDismissNotice={onDismissNotice}
        onAuthorize={() => {
          setCardNotice(null);
          setErr(null);
          onLaunchRuntimeSetup(card.plugin, null);
        }}
        onUpdate={() => onUpdateRuntimePlugin(card.plugin, card.accounts.length)}
        onUninstall={() => onUninstallRuntimePlugin(card.plugin, card.accounts.length)}
        onRevoke={(account) => onRevokeRuntimeAccount(account)}
        onReauthorize={(account) => onReauthorizeRuntimeAccount(account, card.plugin)}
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
  }

  const u = card.u;
  const githubOauth = u.slug === "github" && data?.providers.some((p) => p.id === "github");
  const managementMeta = u.system === "declarative" ? u.management : undefined;
  const bindableDecl = u.system === "declarative" && u.management.canBind ? u.decl : null;

  return (
    <ProviderCard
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
      notice={suppressNotice ? null : noticeFor(u.slug)}
      onDismissNotice={onDismissNotice}
      onBind={() => onStartBind(u)}
      canBind={githubOauth || (managementMeta ? managementMeta.canBind : true)}
      onBindToken={githubOauth && bindableDecl ? () => onBindDeclarative(bindableDecl) : undefined}
      management={managementMeta}
      onOpenMarketplace={isWorkspace ? undefined : onOpenMarketplace}
      onUpdate={managementMeta ? () => onUpdateMarketConnector(managementMeta) : undefined}
      onUninstallMarket={
        managementMeta ? () => onUninstallMarketConnector(managementMeta) : undefined
      }
      onUnbind={onUnbind}
      onRename={onRename}
      onRelink={(c) => onRelink(u, c)}
      onProbe={onProbeDeclConnection}
      probingConnectionId={probingDeclId}
    />
  );
}
