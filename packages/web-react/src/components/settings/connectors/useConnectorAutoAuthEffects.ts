import { useEffect } from "react";
import type {
  LocalPlugin,
  RuntimePluginAccount,
  RuntimePluginCatalogEntry,
} from "../../../lib/connectors";
import type { UnifiedProvider } from "../../../lib/pluginDirectory";
import type { RemoteMcpServerView } from "../../../lib/remoteMcpApi";
import type { RemoteMcpPreset } from "../../../lib/remoteMcpPresets";
import type { MarketplaceCard } from "../../../lib/types";
import type { CardNotice, UnifiedConnection } from "../plugins/shared";
import {
  resolveAutoAuthorizeAction,
  resolvePendingAuthAfterInstallAction,
} from "./resolveAutoAuthorize";
import type { PendingAuthAfterInstall, PresetConnectTarget } from "./types";

export interface UseConnectorAutoAuthEffectsParams {
  isWorkspace: boolean;
  loading: boolean;
  completedReloadSeq: number;
  pendingAuthAfterInstall: PendingAuthAfterInstall | null;
  setPendingAuthAfterInstall: (next: PendingAuthAfterInstall | null) => void;
  autoAuthorizePluginSlug?: string | null;
  onAutoAuthorizeConsumed?: () => void;
  remoteServersLoaded: boolean;
  marketConnectorsLoaded: boolean;
  localPlugins: readonly LocalPlugin[];
  runtimeCatalog: readonly RuntimePluginCatalogEntry[];
  runtimeAccounts: readonly RuntimePluginAccount[];
  unified: readonly UnifiedProvider[];
  v1ConnsBySlug: ReadonlyMap<string, UnifiedConnection[]>;
  declConnsBySlug: ReadonlyMap<string, UnifiedConnection[]>;
  consumerStorePresets: readonly RemoteMcpPreset[];
  matchedServerByPresetSlug: ReadonlyMap<string, RemoteMcpServerView>;
  discoverableMarketConnectors: readonly MarketplaceCard[];
  customRemoteServers: readonly RemoteMcpServerView[];
  setSelected: (key: string | null) => void;
  setCardNotice: (notice: CardNotice | null) => void;
  setErr: (err: string | null) => void;
  startBind: (u: UnifiedProvider) => void;
  onLaunchRuntimeSetup: (plugin: RuntimePluginCatalogEntry, relinkAccountId: string | null) => void;
  setPresetConnectTarget: (target: PresetConnectTarget | null) => void;
  toast: (msg: string, tone?: "info" | "success" | "error") => void;
}

/**
 * 收口社区插件安装后自动授权与外部深度链接「去授权」两个短小副作用，
 * 彻底取代原先 181 行单体 useEffect。
 */
export function useConnectorAutoAuthEffects({
  isWorkspace,
  loading,
  completedReloadSeq,
  pendingAuthAfterInstall,
  setPendingAuthAfterInstall,
  autoAuthorizePluginSlug,
  onAutoAuthorizeConsumed,
  remoteServersLoaded,
  marketConnectorsLoaded,
  localPlugins,
  runtimeCatalog,
  runtimeAccounts,
  unified,
  v1ConnsBySlug,
  declConnsBySlug,
  consumerStorePresets,
  matchedServerByPresetSlug,
  discoverableMarketConnectors,
  customRemoteServers,
  setSelected,
  setCardNotice,
  setErr,
  startBind,
  onLaunchRuntimeSetup,
  setPresetConnectTarget,
  toast,
}: UseConnectorAutoAuthEffectsParams) {
  useEffect(() => {
    if (
      loading ||
      !pendingAuthAfterInstall ||
      completedReloadSeq < pendingAuthAfterInstall.afterReloadSeq
    ) {
      return;
    }
    const action = resolvePendingAuthAfterInstallAction(
      pendingAuthAfterInstall,
      runtimeCatalog,
      unified,
    );
    setPendingAuthAfterInstall(null);

    if (action.kind === "missing") {
      toast(action.toastText, "info");
      return;
    }

    setSelected(action.selectedKey);
    if (action.launchRuntimeSetup) {
      onLaunchRuntimeSetup(action.launchRuntimeSetup, null);
    } else if (action.launchBind) {
      startBind(action.launchBind);
    }
  }, [
    completedReloadSeq,
    loading,
    onLaunchRuntimeSetup,
    pendingAuthAfterInstall,
    runtimeCatalog,
    setPendingAuthAfterInstall,
    setSelected,
    startBind,
    toast,
    unified,
  ]);

  useEffect(() => {
    if (loading || !autoAuthorizePluginSlug) return;
    const action = resolveAutoAuthorizeAction({
      slug: autoAuthorizePluginSlug,
      isWorkspace,
      remoteServersLoaded,
      marketConnectorsLoaded,
      localPlugins,
      runtimeCatalog,
      runtimeAccounts,
      unified,
      v1ConnsBySlug,
      declConnsBySlug,
      consumerStorePresets,
      matchedServerByPresetSlug,
      discoverableMarketConnectors,
      customRemoteServers,
    });
    if (action.kind === "wait") return;

    setSelected(action.selectedKey);
    onAutoAuthorizeConsumed?.();
    if (action.clearNoticeAndErr) {
      setCardNotice(null);
      setErr(null);
    }
    if (action.notice !== undefined) {
      setCardNotice(action.notice);
    }
    if (action.launchBind) {
      startBind(action.launchBind);
    } else if (action.launchRuntimeSetup) {
      onLaunchRuntimeSetup(action.launchRuntimeSetup, null);
    } else if (action.launchPresetConnect) {
      setPresetConnectTarget(action.launchPresetConnect);
    }
  }, [
    autoAuthorizePluginSlug,
    consumerStorePresets,
    customRemoteServers,
    declConnsBySlug,
    discoverableMarketConnectors,
    isWorkspace,
    loading,
    localPlugins,
    marketConnectorsLoaded,
    matchedServerByPresetSlug,
    onAutoAuthorizeConsumed,
    onLaunchRuntimeSetup,
    remoteServersLoaded,
    runtimeAccounts,
    runtimeCatalog,
    setCardNotice,
    setErr,
    setPresetConnectTarget,
    setSelected,
    startBind,
    unified,
    v1ConnsBySlug,
  ]);
}
