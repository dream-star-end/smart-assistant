import {
  type LocalPlugin,
  type RuntimePluginAccount,
  type RuntimePluginCatalogEntry,
  isPublicAuthMode,
} from "../../../lib/connectors";
import { type UnifiedProvider, pluginAccountState } from "../../../lib/pluginDirectory";
import { getPluginStoreMeta } from "../../../lib/pluginStoreCatalog";
import type { RemoteMcpServerView } from "../../../lib/remoteMcpApi";
import type { RemoteMcpPreset } from "../../../lib/remoteMcpPresets";
import type { MarketplaceCard } from "../../../lib/types";
import type { CardNotice, UnifiedConnection } from "../plugins/shared";
import {
  CUSTOM_REMOTE_KEY_PREFIX,
  type PendingAuthAfterInstall,
  type PresetConnectTarget,
  isInstantInstallPreset,
} from "./types";

export type AutoAuthorizeAction =
  | { kind: "wait" }
  | {
      kind: "apply";
      selectedKey: string;
      clearNoticeAndErr?: boolean;
      notice?: CardNotice | null;
      launchBind?: UnifiedProvider;
      launchRuntimeSetup?: RuntimePluginCatalogEntry;
      launchPresetConnect?: PresetConnectTarget;
    };

export interface ResolveAutoAuthorizeInput {
  slug: string;
  isWorkspace: boolean;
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
}

function resolveProviderAutoAuthorize(
  providerCard: UnifiedProvider,
  v1ConnsBySlug: ReadonlyMap<string, UnifiedConnection[]>,
  declConnsBySlug: ReadonlyMap<string, UnifiedConnection[]>,
): AutoAuthorizeAction {
  const count =
    (v1ConnsBySlug.get(providerCard.slug)?.length ?? 0) +
    (providerCard.system === "declarative"
      ? (declConnsBySlug.get(providerCard.slug)?.length ?? 0)
      : 0);

  if (count > 0) {
    const isPublic =
      providerCard.system === "declarative" &&
      isPublicAuthMode(providerCard.management.contract?.authMode);
    return {
      kind: "apply",
      selectedKey: providerCard.slug,
      clearNoticeAndErr: true,
      notice: {
        slug: providerCard.slug,
        tone: "success",
        text: isPublic
          ? `${providerCard.label}已启用，可以直接让助手使用。`
          : `${providerCard.label}已连接 ${count} 个账号；需要再绑一个时点「绑定」。`,
      },
    };
  }

  const bindable =
    providerCard.slug !== "github" &&
    (providerCard.system === "v1"
      ? true
      : providerCard.management.canBind && Boolean(providerCard.decl));

  if (bindable) {
    return {
      kind: "apply",
      selectedKey: providerCard.slug,
      clearNoticeAndErr: true,
      launchBind: providerCard,
    };
  }

  const isSimpleBind = providerCard.slug === "github" || providerCard.system === "v1";
  return {
    kind: "apply",
    selectedKey: providerCard.slug,
    clearNoticeAndErr: true,
    notice: {
      slug: providerCard.slug,
      tone: isSimpleBind ? "success" : "warning",
      text: isSimpleBind
        ? `点「绑定」即可连接${providerCard.label}账号。`
        : `${providerCard.label}当前不可用，请稍后重试。`,
    },
  };
}

function resolveRuntimeAutoAuthorize(
  slug: string,
  plugin: RuntimePluginCatalogEntry | undefined,
  account: RuntimePluginAccount | undefined,
  staleAccount: RuntimePluginAccount | undefined,
): AutoAuthorizeAction | null {
  if (account) {
    return {
      kind: "apply",
      selectedKey: slug,
      notice: {
        slug,
        tone: "success",
        text:
          plugin?.slug === "literature-db"
            ? "文献数据库账号已连接。"
            : `${plugin?.label ?? "插件"}账号已授权，无需重复扫码。`,
      },
    };
  }
  if (staleAccount) {
    return {
      kind: "apply",
      selectedKey: slug,
      notice: {
        slug,
        tone: "warning",
        text:
          plugin?.slug === "literature-db"
            ? pluginAccountState(staleAccount, plugin).needsReauth
              ? "文献数据库登录已失效，请点击账号行上的「重新登录」。"
              : "文献数据库登录已保存，检索暂未启用。"
            : `${plugin?.label ?? "插件"}账号的登录已失效，点击账号行上的「重新扫码授权」即可恢复。`,
      },
    };
  }
  if (plugin?.installedCurrent && plugin.available) {
    return {
      kind: "apply",
      selectedKey: slug,
      clearNoticeAndErr: true,
      launchRuntimeSetup: plugin,
    };
  }
  if (plugin) {
    return {
      kind: "apply",
      selectedKey: slug,
      notice: {
        slug,
        tone: "warning",
        text: `${plugin.label}尚未安装到当前版本，请在当前插件商店中安装或更新后重试。`,
      },
    };
  }
  return null;
}

function resolvePresetAutoAuthorize(
  preset: RemoteMcpPreset,
  matched: RemoteMcpServerView | null,
): AutoAuthorizeAction {
  if (matched && !matched.lastProbeError) {
    const meta = getPluginStoreMeta(preset.slug, { label: preset.shortName });
    return {
      kind: "apply",
      selectedKey: preset.slug,
      clearNoticeAndErr: true,
      notice: {
        slug: preset.slug,
        tone: "success",
        text: `${meta.displayName}已连接，可以直接让助手使用。`,
      },
    };
  }
  if (!matched && isInstantInstallPreset(preset)) {
    // 免配置成熟插件直接在详情页提供「一键启用」，不弹凭据弹窗
    return {
      kind: "apply",
      selectedKey: preset.slug,
      clearNoticeAndErr: true,
    };
  }
  return {
    kind: "apply",
    selectedKey: preset.slug,
    clearNoticeAndErr: true,
    launchPresetConnect: { preset, editingServer: matched },
  };
}

/**
 * 纯函数解析外部深度链接 / 专家卡片「去授权」目标，彻底拆分原 181 行巨型 useEffect。
 */
export function resolveAutoAuthorizeAction(
  input: ResolveAutoAuthorizeInput,
): AutoAuthorizeAction {
  const {
    slug,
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
  } = input;

  if (localPlugins.some((p) => p.name === slug)) {
    return { kind: "apply", selectedKey: slug };
  }

  const plugin = runtimeCatalog.find((item) => item.slug === slug);
  const account = runtimeAccounts.find((item) => item.provider === slug && item.executable);
  const staleAccount = runtimeAccounts.find((item) => item.provider === slug && !item.executable);
  const providerCard = plugin ? undefined : unified.find((u) => u.slug === slug);

  if (providerCard) {
    return resolveProviderAutoAuthorize(providerCard, v1ConnsBySlug, declConnsBySlug);
  }

  const runtimeAction = resolveRuntimeAutoAuthorize(slug, plugin, account, staleAccount);
  if (runtimeAction) {
    return runtimeAction;
  }

  const preset = consumerStorePresets.find((p) => p.slug === slug);
  if (preset) {
    if (isWorkspace && !remoteServersLoaded) return { kind: "wait" };
    return resolvePresetAutoAuthorize(preset, matchedServerByPresetSlug.get(preset.slug) ?? null);
  }

  if (isWorkspace && (!remoteServersLoaded || !marketConnectorsLoaded)) {
    return { kind: "wait" };
  }

  const marketCard = discoverableMarketConnectors.find((c) => c.slug === slug);
  if (marketCard) {
    return { kind: "apply", selectedKey: marketCard.slug, clearNoticeAndErr: true };
  }

  const customSrv = isWorkspace
    ? customRemoteServers.find(
        (s) => s.slug === slug || `${CUSTOM_REMOTE_KEY_PREFIX}${s.id}` === slug,
      )
    : undefined;
  if (customSrv) {
    return {
      kind: "apply",
      selectedKey: `${CUSTOM_REMOTE_KEY_PREFIX}${customSrv.id}`,
      clearNoticeAndErr: true,
    };
  }

  return {
    kind: "apply",
    selectedKey: slug,
    notice: {
      slug,
      tone: "warning",
      text: "插件尚未安装到当前版本，请在当前插件商店中安装或更新后重试。",
    },
  };
}

export type PostInstallAuthAction =
  | { kind: "missing"; toastText: string }
  | {
      kind: "open";
      selectedKey: string;
      launchRuntimeSetup?: RuntimePluginCatalogEntry;
      launchBind?: UnifiedProvider;
    };

/** 纯函数解析社区插件安装完成后的详情定位与授权弹层拉起策略。 */
export function resolvePendingAuthAfterInstallAction(
  pending: PendingAuthAfterInstall,
  runtimeCatalog: readonly RuntimePluginCatalogEntry[],
  unified: readonly UnifiedProvider[],
): PostInstallAuthAction {
  const { slug: targetSlug, label, skipAuthModal } = pending;
  const plugin = runtimeCatalog.find((item) => item.slug === targetSlug);
  const providerCard = plugin ? undefined : unified.find((u) => u.slug === targetSlug);

  if (!plugin && !providerCard) {
    return {
      kind: "missing",
      toastText: `「${label}」已安装，但插件目录尚未同步，请稍后刷新查看`,
    };
  }

  if (skipAuthModal) {
    return { kind: "open", selectedKey: targetSlug };
  }

  if (plugin?.installedCurrent && plugin.available) {
    return {
      kind: "open",
      selectedKey: targetSlug,
      launchRuntimeSetup: plugin.accountMode !== "none" ? plugin : undefined,
    };
  }

  if (providerCard) {
    const isPublicProvider =
      providerCard.system === "declarative" &&
      isPublicAuthMode(providerCard.management.contract?.authMode);
    const canLaunchBind =
      !isPublicProvider &&
      providerCard.slug !== "github" &&
      (providerCard.system === "v1" ||
        (providerCard.management.canBind && Boolean(providerCard.decl)));
    return {
      kind: "open",
      selectedKey: targetSlug,
      launchBind: canLaunchBind ? providerCard : undefined,
    };
  }

  return { kind: "open", selectedKey: targetSlug };
}
