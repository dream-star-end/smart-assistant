import {
  ChevronLeft,
  ChevronRight,
  Loader2,
  MoreHorizontal,
  Plug,
  Plus,
  Puzzle,
  SearchX,
  Sparkles,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import {
  PLUGIN_STORE_SECTIONS,
  type PluginStoreMeta,
  type PluginStoreSectionId,
} from "../../../lib/pluginStoreCatalog";
import type { MarketplaceMyPublish } from "../../../lib/types";
import { cn } from "../../../lib/utils";
import { MyPublishesSection, type ScopedPublishesState } from "../../publish";
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  EmptyState,
  StatusDot,
  type StatusTone,
  Switch,
} from "../../ui";
import { PluginBrandIcon } from "./PluginBrandIcon";

export type PluginSourceKind = "custom" | "store" | "builtin";
export type MyPluginsFilterId = "all" | "custom" | "store" | "disabled" | "published";

export interface StoreHomeItem {
  key: string;
  meta: PluginStoreMeta;
  /** Consumer-facing display name (from catalog or sanitized server label). */
  label: string;
  /** Concise plain-language summary (1–2 lines). */
  tagline: string;
  /** Richer description shown in 2-line cards when available. */
  description?: string;
  /** Full description used for search matching. */
  searchHaystack: string;
  connected: boolean;
  enabled: boolean;
  enablementKnown: boolean;
  canConnect: boolean;
  broken: boolean;
  statusLabel: string;
  statusTone: StatusTone;
  /** 来源分组：自定义（MCP 等）/ 商店（精选、社区与授权插件）/ 内置（平台预置本机插件）。 */
  sourceKind?: PluginSourceKind;
  /** Can be toggled via switch / overflow menu (enabled/disabled). */
  canToggle?: boolean;
  /** True for community marketplace connectors not yet installed locally. */
  isCommunity?: boolean;
  /** True while silent install / instant preset enable is in flight for this item. */
  installing?: boolean;
}

export interface PluginStoreHomeProps {
  items: readonly StoreHomeItem[];
  loading: boolean;
  searchQuery: string;
  installedOnly: boolean;
  /** 由外层 PluginsWorkspaceView 接管单层二级顶栏时隐藏内层重复顶栏。 */
  hideMyPluginsHeader?: boolean;
  activeSection: PluginStoreSectionId | "all";
  onSectionChange: (section: PluginStoreSectionId | "all") => void;
  onToggleInstalledOnly: (next: boolean) => void;
  onResetFilters: () => void;
  /** 仅清空搜索词（停留在当前「我的插件」视图）。 */
  onClearSearch?: () => void;
  onOpenDetail: (key: string) => void;
  onQuickConnect: (item: StoreHomeItem) => void;
  onToggleEnabled?: (item: StoreHomeItem, enabled: boolean) => void;
  onOpenAiAssist?: () => void;
  onOpenQuickMcp?: () => void;
  onOpenDeveloperDrawer?: () => void;
  /** 社区插件发布状态（用于「全部」紧凑概览与「我发布的」筛选视图）。 */
  publishes?: ScopedPublishesState;
  onPublishNew?: () => void;
  onEditAndResubmit?: (row: MarketplaceMyPublish) => void;
}

const MAX_PREVIEW_ICONS = 4;

const MY_PLUGIN_FILTERS: ReadonlyArray<{ id: MyPluginsFilterId; label: string }> = [
  { id: "all", label: "全部" },
  { id: "custom", label: "自定义" },
  { id: "store", label: "商店安装" },
  { id: "disabled", label: "已停用" },
  { id: "published", label: "我发布的" },
];

const SOURCE_KIND_LABEL: Record<PluginSourceKind, string> = {
  custom: "自定义",
  store: "商店",
  builtin: "内置",
};

const SOURCE_KIND_RANK: Record<PluginSourceKind, number> = {
  custom: 0,
  store: 1,
  builtin: 2,
};

export function PluginStoreHome({
  items,
  loading,
  searchQuery,
  installedOnly,
  hideMyPluginsHeader = false,
  activeSection,
  onSectionChange,
  onToggleInstalledOnly,
  onResetFilters,
  onClearSearch,
  onOpenDetail,
  onQuickConnect,
  onToggleEnabled,
  onOpenAiAssist,
  onOpenQuickMcp,
  onOpenDeveloperDrawer,
  publishes,
  onPublishNew,
  onEditAndResubmit,
}: PluginStoreHomeProps) {
  const [mineFilter, setMineFilter] = useState<MyPluginsFilterId>("all");
  const needle = searchQuery.trim().toLowerCase();

  useEffect(() => {
    if (!installedOnly) {
      setMineFilter("all");
    }
  }, [installedOnly]);

  const installedItems = useMemo(
    () =>
      items
        .filter((it) => it.connected)
        .sort((a, b) => {
          const brokenDiff = Number(b.broken) - Number(a.broken);
          if (brokenDiff !== 0) return brokenDiff;
          const rankDiff =
            SOURCE_KIND_RANK[a.sourceKind ?? "store"] -
            SOURCE_KIND_RANK[b.sourceKind ?? "store"];
          if (rankDiff !== 0) return rankDiff;
          return Number(b.enabled) - Number(a.enabled);
        }),
    [items],
  );

  const visibleMyItems = useMemo(() => {
    if (!installedOnly || mineFilter === "published") return [];
    return installedItems.filter((it) => {
      const sourceKind = it.sourceKind ?? "store";
      if (mineFilter === "custom" && sourceKind !== "custom") return false;
      if (mineFilter === "store" && sourceKind !== "store") return false;
      if (mineFilter === "disabled" && it.enabled) return false;
      if (needle && !it.searchHaystack.includes(needle)) return false;
      return true;
    });
  }, [installedItems, installedOnly, mineFilter, needle]);

  const sectionCounts = useMemo(() => {
    const counts = new Map<PluginStoreSectionId, number>();
    for (const sec of PLUGIN_STORE_SECTIONS) counts.set(sec.id, 0);
    for (const it of items) {
      if (it.meta.instantInstall) {
        counts.set("instant", (counts.get("instant") ?? 0) + 1);
      }
      if (it.meta.section !== "instant") {
        counts.set(it.meta.section, (counts.get(it.meta.section) ?? 0) + 1);
      }
    }
    return counts;
  }, [items]);

  const filterPills = useMemo(() => {
    const pills: Array<{ id: PluginStoreSectionId | "all"; label: string }> = [
      { id: "all", label: "全部" },
    ];
    for (const sec of PLUGIN_STORE_SECTIONS) {
      if ((sectionCounts.get(sec.id) ?? 0) > 0) {
        pills.push({ id: sec.id, label: sec.label });
      }
    }
    return pills;
  }, [sectionCounts]);

  const effectiveSection: PluginStoreSectionId | "all" = filterPills.some(
    (p) => p.id === activeSection,
  )
    ? activeSection
    : "all";

  const filteredItems = useMemo(() => {
    if (installedOnly) return [];
    const matched = items.filter((it) => {
      if (effectiveSection === "instant") {
        if (!it.meta.instantInstall) return false;
      } else if (effectiveSection !== "all" && it.meta.section !== effectiveSection) {
        return false;
      }
      if (needle && !it.searchHaystack.includes(needle)) {
        return false;
      }
      return true;
    });

    // 默认「全部」流中优先展示热门与即装即用的成熟精选插件
    if (effectiveSection === "all" && !needle) {
      return [...matched].sort((a, b) => {
        const popDiff = Number(Boolean(b.meta.popular)) - Number(Boolean(a.meta.popular));
        if (popDiff !== 0) return popDiff;
        const instantDiff =
          Number(Boolean(b.meta.instantInstall)) - Number(Boolean(a.meta.instantInstall));
        if (instantDiff !== 0) return instantDiff;
        return Number(Boolean(a.isCommunity)) - Number(Boolean(b.isCommunity));
      });
    }
    return matched;
  }, [items, installedOnly, effectiveSection, needle]);

  if (loading) {
    return (
      <div className="flex flex-col gap-5" data-testid="plugins-store-skeleton">
        <div className="h-[72px] w-full animate-pulse rounded-[18px] border border-border bg-surface" />
        <div className="flex items-center gap-2">
          {[0, 1, 2, 3, 4].map((i) => (
            <div key={i} className="h-8 w-16 animate-pulse rounded-full bg-skeleton" />
          ))}
        </div>
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2 md:gap-3.5">
          {[0, 1, 2, 3, 4, 5].map((i) => (
            <div
              key={i}
              className="flex items-center gap-3.5 rounded-[18px] border border-border bg-surface p-4"
            >
              <div className="size-12 shrink-0 animate-pulse rounded-xl bg-skeleton" />
              <div className="flex flex-1 flex-col gap-2">
                <div className="h-4 w-28 animate-pulse rounded-md bg-skeleton" />
                <div className="h-3.5 w-48 animate-pulse rounded-md bg-skeleton" />
              </div>
              <div className="size-9 shrink-0 animate-pulse rounded-xl bg-skeleton" />
            </div>
          ))}
        </div>
      </div>
    );
  }

  // Secondary View: 「我的插件」（与「我的技能」1:1 对称：单层顶栏 + 5 栏筛选胶囊 + 来源小标 + 发布概览）
  if (installedOnly) {
    const showCompactPublishes =
      mineFilter === "all" &&
      !needle &&
      Boolean(publishes && (publishes.items.length > 0 || publishes.error));
    const handleClearMineSearch = () => {
      if (onClearSearch) onClearSearch();
      else onResetFilters();
    };

    return (
      <div className="flex flex-col gap-4 pb-6" data-testid="my-plugins-view">
        {!hideMyPluginsHeader && (
          <header className="flex items-center justify-between gap-3">
            <button
              type="button"
              onClick={() => onToggleInstalledOnly(false)}
              aria-label="返回全部插件"
              className="oc-btn-tactile inline-flex size-9 shrink-0 items-center justify-center rounded-full border border-border bg-surface text-fg shadow-soft transition-colors hover:border-border-strong hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <ChevronLeft size={18} strokeWidth={1.85} aria-hidden="true" />
            </button>

            <div className="flex min-w-0 items-center gap-2">
              <h2 className="truncate text-[16px] font-semibold tracking-tight text-fg">
                我的插件
              </h2>
              {installedItems.length > 0 && (
                <span className="rounded-full bg-hover px-2 py-0.5 text-caption font-medium tabular-nums text-muted">
                  {installedItems.length}
                </span>
              )}
            </div>

            {onOpenDeveloperDrawer ? (
              <button
                type="button"
                onClick={onOpenDeveloperDrawer}
                className="oc-btn-tactile inline-flex h-9 shrink-0 items-center gap-1.5 rounded-full border border-border bg-surface px-3.5 text-meta font-medium text-fg shadow-soft transition-colors hover:border-border-strong hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <span>管理</span>
              </button>
            ) : (
              <div className="size-9 shrink-0" aria-hidden="true" />
            )}
          </header>
        )}

        <fieldset
          aria-label="我的插件筛选"
          data-testid="my-plugins-filter-pills"
          className="no-scrollbar m-0 flex min-w-0 items-center gap-1.5 overflow-x-auto border-0 p-0 pb-0.5"
        >
          {MY_PLUGIN_FILTERS.map((pill) => {
            const active = mineFilter === pill.id;
            const publishCount = pill.id === "published" ? (publishes?.publishedCount ?? 0) : 0;
            return (
              <button
                key={pill.id}
                type="button"
                data-active={active ? "true" : undefined}
                data-testid={
                  pill.id === "published" ? "my-plugins-published-filter-pill" : undefined
                }
                aria-pressed={active}
                onClick={() => setMineFilter(pill.id)}
                className="oc-skill-cat-pill inline-flex items-center gap-1.5 outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-10"
              >
                <span>{pill.label}</span>
                {publishCount > 0 && (
                  <span
                    data-testid="my-plugins-published-count"
                    className="inline-flex min-w-4 items-center justify-center rounded-full bg-hover px-1.5 text-micro font-medium tabular-nums text-muted"
                  >
                    {publishCount}
                  </span>
                )}
              </button>
            );
          })}
        </fieldset>

        {mineFilter === "published" ? (
          publishes ? (
            <div data-testid="my-plugins-publishes-section">
              <MyPublishesSection
                kind="connector"
                items={publishes.items}
                loading={publishes.loading}
                error={publishes.error}
                busyVersionId={publishes.busyVersionId}
                busySlug={publishes.busySlug}
                onRefresh={() => void publishes.refresh()}
                onPublishNew={onPublishNew}
                onEditAndResubmit={onEditAndResubmit}
                onWithdraw={(row) => void publishes.withdraw(row)}
                onUnlist={(row) => void publishes.unlist(row)}
              />
            </div>
          ) : (
            <div className="rounded-[18px] border border-border bg-surface py-10">
              <EmptyState
                icon={Plug}
                title="还没有社区发布记录"
                hint="把你的自定义插件发布到社区后，可以在这里追踪审核与上架状态。"
              />
            </div>
          )
        ) : (
          <>
            {showCompactPublishes && publishes && (
              <div data-testid="my-plugins-publishes-section">
                <MyPublishesSection
                  kind="connector"
                  variant="compact"
                  items={publishes.items}
                  loading={publishes.loading}
                  error={publishes.error}
                  busyVersionId={publishes.busyVersionId}
                  busySlug={publishes.busySlug}
                  onRefresh={() => void publishes.refresh()}
                  onPublishNew={onPublishNew}
                  onEditAndResubmit={onEditAndResubmit}
                  onWithdraw={(row) => void publishes.withdraw(row)}
                  onUnlist={(row) => void publishes.unlist(row)}
                />
              </div>
            )}

            {visibleMyItems.length === 0 ? (
              <div className="rounded-[18px] border border-border bg-surface py-10">
                <EmptyState
                  icon={needle || mineFilter !== "all" ? SearchX : Plug}
                  title={
                    needle
                      ? "没有找到匹配的插件"
                      : mineFilter === "custom"
                        ? "还没有自定义插件"
                        : mineFilter === "store"
                          ? "还没有从商店安装的插件"
                          : mineFilter === "disabled"
                            ? "当前没有已停用的插件"
                            : "还没有已连接的插件"
                  }
                  hint={
                    needle
                      ? `在我的插件中没有找到包含「${searchQuery.trim()}」的项目。`
                      : mineFilter === "custom"
                        ? "通过 AI 帮我接入、粘贴 MCP 地址或导入 OpenAPI 添加的插件会显示在这里。"
                        : mineFilter === "store"
                          ? "去插件商店挑选常用工具，点一下 + 即可一键启用。"
                          : mineFilter === "disabled"
                            ? "关闭某个插件的开关后，它会收纳到这里，随时可以重新启用。"
                            : "返回推荐列表挑选常用插件，点一下 + 即可一键启用，或让 AI 帮你接入自定义工具。"
                  }
                  action={
                    needle ? (
                      <Button size="sm" variant="secondary" onClick={handleClearMineSearch}>
                        清除搜索
                      </Button>
                    ) : mineFilter === "custom" ? (
                      <div className="flex flex-wrap items-center justify-center gap-2">
                        {onOpenAiAssist ? (
                          <Button size="sm" variant="primary" onClick={onOpenAiAssist}>
                            <Sparkles size={14} strokeWidth={1.8} aria-hidden="true" />
                            <span>让 AI 帮我接入</span>
                          </Button>
                        ) : (
                          <Button
                            size="sm"
                            variant="secondary"
                            onClick={() => setMineFilter("all")}
                          >
                            查看全部插件
                          </Button>
                        )}
                        {onOpenQuickMcp && (
                          <Button size="sm" variant="secondary" onClick={onOpenQuickMcp}>
                            粘贴 MCP 地址
                          </Button>
                        )}
                      </div>
                    ) : mineFilter === "store" ? (
                      <Button
                        size="sm"
                        variant="primary"
                        onClick={() => onToggleInstalledOnly(false)}
                      >
                        去商店看看
                      </Button>
                    ) : mineFilter === "disabled" ? (
                      <Button
                        size="sm"
                        variant="secondary"
                        onClick={() => setMineFilter("all")}
                      >
                        查看全部插件
                      </Button>
                    ) : (
                      <div className="flex flex-wrap items-center justify-center gap-2">
                        <Button
                          size="sm"
                          variant="primary"
                          onClick={() => onToggleInstalledOnly(false)}
                        >
                          去挑选插件
                        </Button>
                        {onOpenAiAssist && (
                          <Button size="sm" variant="secondary" onClick={onOpenAiAssist}>
                            <Sparkles size={14} strokeWidth={1.8} aria-hidden="true" />
                            <span>让 AI 帮我接入</span>
                          </Button>
                        )}
                      </div>
                    )
                  }
                />
              </div>
            ) : (
              <ul
                data-testid="plugins-workspace-grid"
                className="grid grid-cols-1 gap-3 md:grid-cols-2 md:gap-3.5"
              >
                {visibleMyItems.map((item) => {
                  const cardDesc = item.description?.trim() || item.tagline;
                  const sourceKind = item.sourceKind ?? "store";
                  const sourceLabel = SOURCE_KIND_LABEL[sourceKind];
                  const brokenBadgeText =
                    item.statusLabel === "连接异常" || item.statusLabel === "凭据需关注"
                      ? item.statusLabel
                      : "需重新授权";
                  return (
                    <li
                      key={item.key}
                      data-plugin-card={item.key}
                      className="oc-plugin-card flex items-center gap-3.5 rounded-[18px] p-3.5 sm:p-4"
                    >
                      <button
                        type="button"
                        onClick={() => onOpenDetail(item.key)}
                        aria-label={`${item.label}：${item.statusLabel}，打开详情`}
                        className="flex min-w-0 flex-1 items-center gap-3.5 rounded-xl text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        <PluginBrandIcon
                          slug={item.key}
                          name={item.label}
                          brandKey={item.meta.brandKey}
                          size="md"
                          className={cn(!item.enabled && "opacity-55")}
                        />
                        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                          <span className="flex min-w-0 flex-wrap items-center gap-1.5">
                            <span className="truncate text-[15px] font-semibold text-fg">
                              {item.label}
                            </span>
                            <span
                              data-testid={`my-plugin-source-${item.key}`}
                              className="inline-flex shrink-0 items-center rounded-md bg-hover px-1.5 py-0.5 text-micro font-medium text-muted"
                            >
                              {sourceLabel}
                            </span>
                            {item.broken && (
                              <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-warning-soft px-2 py-0.5 text-caption font-medium text-warning">
                                <StatusDot tone="warning" />
                                <span>{brokenBadgeText}</span>
                              </span>
                            )}
                            {!item.broken && !item.enabled && (
                              <span className="inline-flex shrink-0 items-center rounded-full bg-hover px-2 py-0.5 text-caption font-medium text-faint">
                                已停用
                              </span>
                            )}
                          </span>
                          <span className="line-clamp-2 text-meta leading-[1.5] text-muted">
                            {cardDesc}
                          </span>
                        </span>
                      </button>

                      <div className="flex shrink-0 items-center gap-2">
                        {item.canToggle && onToggleEnabled ? (
                          <Switch
                            checked={item.enabled}
                            disabled={!item.enablementKnown}
                            aria-label={`启用「${item.label}」`}
                            className="oc-plugin-switch"
                            onCheckedChange={(checked) => onToggleEnabled(item, checked)}
                          />
                        ) : (
                          <button
                            type="button"
                            onClick={() => onOpenDetail(item.key)}
                            aria-label={`管理「${item.label}」`}
                            className="oc-plugin-plus-btn flex size-9 items-center justify-center rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          >
                            <ChevronRight size={17} strokeWidth={1.85} aria-hidden="true" />
                          </button>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </>
        )}
      </div>
    );
  }

  if (items.length === 0) {
    return (
      <div className="rounded-[18px] border border-border bg-surface py-10">
        <EmptyState
          icon={Plug}
          title="还没有可用插件"
          hint="告诉 AI 你想接入什么服务或工具，助手会帮你自动查找并完成配置。"
          action={
            onOpenAiAssist ? (
              <Button size="sm" variant="primary" onClick={onOpenAiAssist}>
                <Sparkles size={14} strokeWidth={1.8} aria-hidden="true" />
                <span>让 AI 帮我接入</span>
              </Button>
            ) : onOpenDeveloperDrawer ? (
              <Button size="sm" variant="secondary" onClick={onOpenDeveloperDrawer}>
                <span>高级管理</span>
              </Button>
            ) : undefined
          }
        />
      </div>
    );
  }

  // Primary View: 插件首页
  const previewInstalled = installedItems.slice(0, MAX_PREVIEW_ICONS);
  const overflowInstalledCount = Math.max(0, installedItems.length - MAX_PREVIEW_ICONS);
  const hasAnyBroken = installedItems.some((it) => it.broken);

  return (
    <div className="flex flex-col gap-6 pb-6">
      {/* 顶部「我的插件」独立入口卡（与「我的技能」1:1 对称） */}
      {!needle && (
        <button
          type="button"
          data-testid="my-plugins-entry-card"
          aria-label="打开我的插件"
          onClick={() => onToggleInstalledOnly(true)}
          className="oc-plugin-entry-card group flex w-full items-center justify-between gap-3 rounded-[18px] px-4 py-3.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <span className="flex min-w-0 items-center gap-3.5">
            <span
              aria-hidden="true"
              className="flex size-11 shrink-0 items-center justify-center rounded-xl bg-hover text-fg transition-colors group-hover:bg-active"
            >
              <Puzzle size={20} strokeWidth={1.75} />
            </span>
            <span className="flex min-w-0 flex-col gap-0.5">
              <span className="flex items-center gap-2">
                <span className="truncate text-[15px] font-semibold text-fg">我的插件</span>
                {installedItems.length > 0 && (
                  <span className="rounded-full bg-hover px-2 py-0.5 text-caption font-medium tabular-nums text-muted">
                    {installedItems.length}
                  </span>
                )}
                {hasAnyBroken && <StatusDot tone="warning" />}
              </span>
              <span className="truncate text-meta text-muted">已连接和启用的插件</span>
            </span>
          </span>

          <span className="flex shrink-0 items-center gap-2.5">
            {previewInstalled.length > 0 && (
              <span
                data-testid="plugins-installed-strip"
                className="flex items-center gap-1.5"
                aria-hidden="true"
              >
                {previewInstalled.map((item) => (
                  <span
                    key={item.key}
                    data-installed-tile={item.key}
                    className={cn("relative inline-flex", !item.enabled && "opacity-55")}
                  >
                    <PluginBrandIcon
                      slug={item.key}
                      name={item.label}
                      brandKey={item.meta.brandKey}
                      size="xs"
                    />
                    {item.broken && (
                      <span className="absolute -right-0.5 -top-0.5 flex size-2.5 items-center justify-center rounded-full bg-surface">
                        <StatusDot tone="warning" />
                      </span>
                    )}
                  </span>
                ))}
                {overflowInstalledCount > 0 && (
                  <span className="flex size-7 items-center justify-center rounded-lg bg-hover text-caption font-semibold text-muted">
                    +{overflowInstalledCount}
                  </span>
                )}
              </span>
            )}
            <ChevronRight
              size={18}
              strokeWidth={1.85}
              aria-hidden="true"
              className="text-faint transition-transform group-hover:translate-x-0.5 group-hover:text-fg"
            />
          </span>
        </button>
      )}

      {/* 「推荐」区块头 + 分类胶囊 */}
      <section aria-label={needle ? "搜索结果" : "推荐插件"} className="flex flex-col gap-3.5">
        {!needle ? (
          <div className="flex flex-col gap-3">
            <h2 className="px-0.5 text-[16px] font-semibold tracking-tight text-fg">推荐</h2>
            {filterPills.length > 2 && (
              <fieldset
                className="no-scrollbar -mx-1 m-0 flex items-center gap-1.5 overflow-x-auto border-0 p-0 px-1"
                aria-label="插件分类筛选"
              >
                {filterPills.map((pill) => {
                  const active = effectiveSection === pill.id;
                  return (
                    <button
                      key={pill.id}
                      type="button"
                      aria-pressed={active}
                      onClick={() => onSectionChange(pill.id)}
                      className={cn(
                        "oc-btn-tactile min-h-8 shrink-0 rounded-full px-3.5 py-1 text-body outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-10",
                        active
                          ? "bg-hover font-semibold text-fg ring-1 ring-inset ring-border"
                          : "text-muted hover:bg-hover/60 hover:text-fg",
                      )}
                    >
                      {pill.label}
                    </button>
                  );
                })}
              </fieldset>
            )}
          </div>
        ) : (
          <div className="flex items-center justify-between gap-2 px-0.5">
            <h2 className="text-[15px] font-semibold text-fg">
              搜索结果（{filteredItems.length}）
            </h2>
            <Button size="sm" variant="ghost" onClick={onResetFilters}>
              清除搜索
            </Button>
          </div>
        )}

        {/* 纯白圆角卡片流：移动端单列 / 桌面端双列 */}
        {filteredItems.length === 0 ? (
          <div className="rounded-[18px] border border-border bg-surface py-10">
            <EmptyState
              icon={SearchX}
              title="没有找到匹配的插件"
              hint={
                needle
                  ? `没有名称或功能包含「${searchQuery.trim()}」的插件，也可以直接让 AI 帮你查找接入。`
                  : "当前分类下暂时没有插件。"
              }
              action={
                <div className="flex flex-wrap items-center justify-center gap-2">
                  <Button size="sm" variant="secondary" onClick={onResetFilters}>
                    清除筛选
                  </Button>
                  {onOpenAiAssist && needle && (
                    <Button size="sm" variant="primary" onClick={onOpenAiAssist}>
                      <Sparkles size={14} aria-hidden="true" />
                      <span>让 AI 帮我找</span>
                    </Button>
                  )}
                </div>
              }
            />
          </div>
        ) : (
          <ul
            data-testid="plugins-workspace-grid"
            className="grid grid-cols-1 gap-3 md:grid-cols-2 md:gap-3.5"
          >
            {filteredItems.map((item) => {
              const cardDesc = item.description?.trim() || item.tagline;
              const instantBadgeText =
                !item.connected && !item.isCommunity && (item.meta.instantInstall || item.meta.badgeText)
                  ? (item.meta.badgeText ?? "免配置")
                  : null;
              return (
                <li
                  key={item.key}
                  data-plugin-card={item.key}
                  className="oc-plugin-card group relative flex items-center gap-3.5 rounded-[18px] p-3.5 sm:p-4"
                >
                  <button
                    type="button"
                    onClick={() => onOpenDetail(item.key)}
                    aria-label={`${item.label}：${item.statusLabel}，打开详情`}
                    className="flex min-w-0 flex-1 items-center gap-3.5 rounded-xl text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <PluginBrandIcon
                      slug={item.key}
                      name={item.label}
                      brandKey={item.meta.brandKey}
                      size="md"
                      className={cn(item.connected && !item.enabled && "opacity-60")}
                    />
                    <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                      <span className="flex min-w-0 items-center gap-1.5">
                        <span className="truncate text-[15px] font-semibold text-fg">
                          {item.label}
                        </span>
                        {item.connected && !item.broken && item.enabled && (
                          <StatusDot tone="success" className="size-2" />
                        )}
                        {item.broken && (
                          <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-warning-soft px-2 py-0.5 text-caption font-medium text-warning">
                            <StatusDot tone="warning" />
                            <span>需重新授权</span>
                          </span>
                        )}
                        {!item.broken && item.connected && !item.enabled && (
                          <span className="inline-flex shrink-0 items-center rounded-full bg-hover px-2 py-0.5 text-caption font-medium text-faint">
                            已停用
                          </span>
                        )}
                        {instantBadgeText && (
                          <span
                            data-testid={`plugin-instant-badge-${item.key}`}
                            className="inline-flex shrink-0 items-center rounded-md bg-success-soft/80 px-1.5 py-0.5 text-micro font-medium text-success"
                          >
                            {instantBadgeText}
                          </span>
                        )}
                        {item.isCommunity && !item.connected && (
                          <span className="inline-flex shrink-0 items-center rounded-md bg-hover px-1.5 py-0.5 text-micro font-medium text-muted">
                            社区
                          </span>
                        )}
                      </span>
                      <span className="line-clamp-2 text-meta leading-[1.5] text-muted">
                        {cardDesc}
                      </span>
                    </span>
                  </button>

                  {/* 右侧圆角方钮：未连接显示 + 一键启用/安装，已连接显示 ··· 快捷管理 */}
                  {item.connected ? (
                    <DropdownMenu modal={false}>
                      <DropdownMenuTrigger asChild>
                        <button
                          type="button"
                          aria-label={`管理「${item.label}」`}
                          title={`管理「${item.label}」`}
                          className="oc-plugin-plus-btn flex size-10 shrink-0 items-center justify-center rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:size-9"
                        >
                          <MoreHorizontal size={18} strokeWidth={1.85} aria-hidden="true" />
                        </button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end" className="min-w-[10rem]">
                        <DropdownMenuItem onSelect={() => onOpenDetail(item.key)}>
                          <span>打开详情与设置</span>
                        </DropdownMenuItem>
                        {item.canToggle && onToggleEnabled && item.enablementKnown && (
                          <DropdownMenuItem
                            onSelect={() => onToggleEnabled(item, !item.enabled)}
                          >
                            <span>{item.enabled ? "暂时停用" : "重新启用"}</span>
                          </DropdownMenuItem>
                        )}
                      </DropdownMenuContent>
                    </DropdownMenu>
                  ) : (
                    <button
                      type="button"
                      disabled={Boolean(item.installing)}
                      onClick={() =>
                        item.canConnect ? onQuickConnect(item) : onOpenDetail(item.key)
                      }
                      aria-label={
                        item.meta.instantInstall
                          ? `一键启用「${item.label}」`
                          : `安装「${item.label}」`
                      }
                      title={
                        item.installing
                          ? "正在启用…"
                          : item.meta.instantInstall
                            ? "一键启用（免配置）"
                            : `安装「${item.label}」`
                      }
                      className="oc-plugin-plus-btn flex size-10 shrink-0 items-center justify-center rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60 sm:size-9"
                    >
                      {item.installing ? (
                        <Loader2 size={17} className="animate-spin" aria-hidden="true" />
                      ) : (
                        <Plus size={18} strokeWidth={2} aria-hidden="true" />
                      )}
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </section>

      {/* 底部温暖自然的 AI 协作引导条 */}
      {(onOpenAiAssist || onOpenQuickMcp) && (
        <footer
          data-testid="plugins-ai-assist-footer"
          className="mt-1 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-border/75 bg-surface/70 px-4 py-3.5 text-meta"
        >
          <div className="flex min-w-0 items-center gap-2.5 text-muted">
            <span
              aria-hidden="true"
              className="flex size-8 shrink-0 items-center justify-center rounded-xl bg-hover text-accent"
            >
              <Sparkles size={15} strokeWidth={1.85} />
            </span>
            <span className="leading-snug">
              没找到想要的工具？告诉 AI 你想接入什么，助手帮你自动找并配置
            </span>
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-2">
            {onOpenAiAssist && (
              <Button
                variant="primary"
                size="sm"
                data-testid="plugins-open-ai-assist-footer"
                className="gap-1.5 rounded-xl"
                onClick={onOpenAiAssist}
              >
                <Sparkles size={14} strokeWidth={1.8} aria-hidden="true" />
                <span>让 AI 帮我接入</span>
              </Button>
            )}
            {onOpenQuickMcp && (
              <button
                type="button"
                data-testid="plugins-open-paste-mcp-footer"
                onClick={onOpenQuickMcp}
                className="rounded-lg px-2 py-1 text-caption font-medium text-muted transition-colors hover:bg-hover hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                粘贴 MCP 地址
              </button>
            )}
          </div>
        </footer>
      )}
    </div>
  );
}
