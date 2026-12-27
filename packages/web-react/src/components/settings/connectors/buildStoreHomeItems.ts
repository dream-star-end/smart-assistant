import type { ConnectorsResponse, LocalPlugin } from "../../../lib/connectors";
import type { PluginEntry } from "../../../lib/pluginDirectory";
import { getPluginStoreMeta } from "../../../lib/pluginStoreCatalog";
import type { RemoteMcpServerView } from "../../../lib/remoteMcpApi";
import type { RemoteMcpPreset } from "../../../lib/remoteMcpPresets";
import type { MarketplaceCard } from "../../../lib/types";
import type { PluginRowModel } from "../plugins/PluginList";
import type { StoreHomeItem } from "../plugins/PluginStoreHome";
import {
  CUSTOM_REMOTE_KEY_PREFIX,
  type CatalogCard,
  isInstantInstallPreset,
} from "./types";

export interface BuildStoreHomeItemsInput {
  connectedCards: readonly CatalogCard[];
  localPlugins: readonly LocalPlugin[];
  availableCards: readonly CatalogCard[];
  consumerStorePresets: readonly RemoteMcpPreset[];
  matchedServerByPresetSlug: ReadonlyMap<string, RemoteMcpServerView>;
  customRemoteServers: readonly RemoteMcpServerView[];
  discoverableMarketConnectors: readonly MarketplaceCard[];
  communityConnectorSlugs?: ReadonlySet<string>;
  directory: ReadonlyMap<string, PluginEntry>;
  data: ConnectorsResponse | null;
  preferencesKnown: boolean;
  installingPresetSlug: string | null;
  installingMarketSlug: string | null;
  rowOf: (key: string) => PluginRowModel;
}

/** 构造消费级插件商店首页 /「我的插件」二级页使用的统一 StoreHomeItem 列表。 */
export function buildStoreHomeItems({
  connectedCards,
  localPlugins,
  availableCards,
  consumerStorePresets,
  matchedServerByPresetSlug,
  customRemoteServers,
  discoverableMarketConnectors,
  communityConnectorSlugs,
  directory,
  data,
  preferencesKnown,
  installingPresetSlug,
  installingMarketSlug,
  rowOf,
}: BuildStoreHomeItemsInput): StoreHomeItem[] {
  return [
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
        searchHaystack:
          `${meta.displayName} ${meta.serviceName ?? ""} ${row.label} ${c.key} ${meta.tagline} ${rawDesc} ${meta.developer}`.toLowerCase(),
        connected: true,
        enabled: row.enabled,
        enablementKnown: preferencesKnown,
        canConnect: false,
        broken: c.broken > 0,
        statusLabel: row.enabled ? row.status || "已连接" : "已停用",
        statusTone: row.enabled ? row.tone : "neutral",
        sourceKind: "store",
        canToggle: true,
        isCommunity: communityConnectorSlugs?.has(c.key) || undefined,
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
        searchHaystack:
          `${meta.displayName} ${meta.serviceName ?? ""} ${row.label} ${p.name} ${meta.tagline} ${p.description} ${meta.developer}`.toLowerCase(),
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
        searchHaystack:
          `${meta.displayName} ${meta.serviceName ?? ""} ${row.label} ${c.key} ${meta.tagline} ${rawDesc} ${meta.developer}`.toLowerCase(),
        connected: false,
        enabled: row.enabled,
        enablementKnown: preferencesKnown,
        canConnect,
        broken: false,
        statusLabel: row.status || "未连接",
        statusTone: row.enabled ? row.tone : "neutral",
        sourceKind: "store",
        canToggle: true,
        isCommunity: communityConnectorSlugs?.has(c.key) || undefined,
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
        searchHaystack:
          `${meta.displayName} ${meta.serviceName ?? ""} ${preset.name} ${preset.shortName} ${preset.slug} ${meta.tagline} ${preset.summary} ${preset.vendor} ${preset.keywords.join(" ")}`.toLowerCase(),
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
        searchHaystack:
          `${srv.name} ${srv.slug} ${srv.tools.map((t) => `${t.name} ${t.description ?? ""}`).join(" ")}`.toLowerCase(),
        connected: true,
        enabled: srv.enabled,
        enablementKnown: true,
        canConnect: false,
        broken,
        statusLabel: broken ? "连接异常" : srv.enabled ? "已连接" : "已停用",
        statusTone: broken ? "warning" : srv.enabled ? "success" : "neutral",
        sourceKind: "custom",
        publishSlug: srv.slug,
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
        searchHaystack:
          `${meta.displayName} ${meta.serviceName ?? ""} ${card.name} ${card.slug} ${card.description} ${card.tags.join(" ")}`.toLowerCase(),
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
}
