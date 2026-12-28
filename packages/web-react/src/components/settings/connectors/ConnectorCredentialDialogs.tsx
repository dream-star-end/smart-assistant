import type { ReactNode } from "react";
import { notifyActivePluginsChanged } from "../../../hooks/useActivePluginsList";
import type { PluginAiAssistMode } from "../../../lib/chatCreateTemplates";
import type {
  ConnectorProvider,
  DeclarativeCatalogEntry,
  RuntimePluginCatalogEntry,
} from "../../../lib/connectors";
import type { RemoteMcpServerView } from "../../../lib/remoteMcpApi";
import type { AuthSession, MarketplaceMyPublish } from "../../../lib/types";
import { domainViews, viewSlot } from "../../../hooks/domainViews";
import type { ScopedPublishesState } from "../../../hooks/useScopedPublishes";
import { AiPluginAssistModal } from "../plugins/AiPluginAssistModal";
import { BindDialog, DeclarativeBindDialog } from "../plugins/BindDialogs";
import { LiteratureSetupDialog } from "../plugins/LiteratureSetupDialog";
import { ManagedBrowserSetupDialog } from "../plugins/ManagedBrowserSetupDialog";
import { PluginDeveloperDrawer } from "../plugins/PluginDeveloperDrawer";
import { RemoteMcpModal } from "../plugins/RemoteMcpModal";
import { SimplePresetConnectModal } from "../plugins/SimplePresetConnectModal";
import { type CardNotice, probeErrorText } from "../plugins/shared";
import type { PresetConnectTarget } from "./types";

const CommunityPublishModal = viewSlot(async () => (await domainViews().publish()).CommunityPublishModal);

export interface ConnectorCredentialDialogsProps {
  auth: AuthSession;
  bindFor: ConnectorProvider | null;
  onCloseBindFor: () => void;
  bindDeclFor: DeclarativeCatalogEntry | null;
  onCloseBindDeclFor: () => void;
  setupRuntimeFor: RuntimePluginCatalogEntry | null;
  setupRuntimeAccountId: string | null;
  onCloseRuntimeSetup: (shouldReload?: boolean) => void;
  presetConnectTarget: PresetConnectTarget | null;
  onClosePresetConnect: () => void;
  effectiveAiAssistMode: PluginAiAssistMode | null;
  setAiAssistMode: (mode: PluginAiAssistMode | null) => void;
  effectiveQuickMcpOpen: boolean;
  quickEditingRemoteServer: RemoteMcpServerView | null;
  onOpenQuickMcpCreate: () => void;
  onCloseQuickMcpModal: () => void;
  effectiveDevDrawerOpen: boolean;
  setDevDrawerOpen: (open: boolean) => void;
  remoteMcpServers: RemoteMcpServerView[];
  setRemoteMcpServers: (next: RemoteMcpServerView[]) => void;
  upsertRemoteServer: (saved: RemoteMcpServerView) => void;
  remoteMcpCreateOpen?: boolean;
  effectiveOpenApiOpen: boolean;
  onOpenApiOpenChange: (next: boolean) => void;
  editingRemoteServerId: string | null;
  onClearEditingRemoteServerId: () => void;
  publishModalOpen: boolean;
  revisionTarget: MarketplaceMyPublish | null;
  onPublishModalOpenChange: (next: boolean) => void;
  onOpenPublishNew: () => void;
  onOpenPublishRevision: (row: MarketplaceMyPublish) => void;
  onOpenApiFromPublishModal: () => void;
  publishes: ScopedPublishesState;
  setCardNotice: (notice: CardNotice | null) => void;
  setErr: (err: string | null) => void;
  reload: () => void;
  retry: () => void;
  onAskInChat?: (text: string) => void;
  toast: (msg: string, tone?: "info" | "success" | "error") => void;
  confirmEl: ReactNode;
}

/** OAuth / MCP / 声明式插件 / 运行时扫码 / 开发者抽屉与社区发布弹层合集。 */
export function ConnectorCredentialDialogs({
  auth,
  bindFor,
  onCloseBindFor,
  bindDeclFor,
  onCloseBindDeclFor,
  setupRuntimeFor,
  setupRuntimeAccountId,
  onCloseRuntimeSetup,
  presetConnectTarget,
  onClosePresetConnect,
  effectiveAiAssistMode,
  setAiAssistMode,
  effectiveQuickMcpOpen,
  quickEditingRemoteServer,
  onOpenQuickMcpCreate,
  onCloseQuickMcpModal,
  effectiveDevDrawerOpen,
  setDevDrawerOpen,
  remoteMcpServers,
  setRemoteMcpServers,
  upsertRemoteServer,
  remoteMcpCreateOpen,
  effectiveOpenApiOpen,
  onOpenApiOpenChange,
  editingRemoteServerId,
  onClearEditingRemoteServerId,
  publishModalOpen,
  revisionTarget,
  onPublishModalOpenChange,
  onOpenPublishNew,
  onOpenPublishRevision,
  onOpenApiFromPublishModal,
  publishes,
  setCardNotice,
  setErr,
  reload,
  retry,
  onAskInChat,
  toast,
  confirmEl,
}: ConnectorCredentialDialogsProps) {
  return (
    <>
      <BindDialog
        auth={auth}
        provider={bindFor}
        onClose={onCloseBindFor}
        onBound={() => {
          onCloseBindFor();
          notifyActivePluginsChanged();
          reload();
        }}
      />
      <DeclarativeBindDialog
        auth={auth}
        entry={bindDeclFor}
        onClose={onCloseBindDeclFor}
        onBound={() => {
          onCloseBindDeclFor();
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
          onClose={() => onCloseRuntimeSetup(true)}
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
          onClose={() => onCloseRuntimeSetup(false)}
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
        onClose={onClosePresetConnect}
        onServerChange={upsertRemoteServer}
        onSaved={(saved) => {
          upsertRemoteServer(saved);
          notifyActivePluginsChanged();
          if (saved.lastProbeError) {
            toast(`已保存「${saved.name}」，但连接检测异常：${probeErrorText(saved.lastProbeError)}`, "error");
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
        onSwitchToPasteMcp={onOpenQuickMcpCreate}
        onSwitchToManualPublish={onOpenPublishNew}
      />
      <RemoteMcpModal
        auth={auth}
        open={effectiveQuickMcpOpen}
        editing={quickEditingRemoteServer}
        onClose={onCloseQuickMcpModal}
        onSaved={(saved) => {
          upsertRemoteServer(saved);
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
        onOpenPublish={onOpenPublishNew}
        onEditAndResubmit={onOpenPublishRevision}
        publishes={publishes}
        initialAddOpen={remoteMcpCreateOpen}
        initialOpenApiOpen={effectiveOpenApiOpen}
        onOpenApiOpenChange={onOpenApiOpenChange}
        initialEditingServerId={editingRemoteServerId}
        onEditingServerConsumed={onClearEditingRemoteServerId}
      />
      <CommunityPublishModal
        open={publishModalOpen}
        onOpenChange={onPublishModalOpenChange}
        auth={auth}
        kind="connector"
        revisionOf={revisionTarget}
        existingPublishes={publishes.items}
        onAskInChat={onAskInChat}
        onOpenApiImport={onOpenApiFromPublishModal}
        onPublished={() => {
          void publishes.refresh();
          retry();
        }}
      />
      {confirmEl}
    </>
  );
}
