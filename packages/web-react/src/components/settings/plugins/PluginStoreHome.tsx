import "../../../styles/plugin-store.css";
import { ChevronLeft, ChevronRight, Plug, Puzzle, SearchX, Sparkles } from "lucide-react";
import { useEffect, useMemo } from "react";
import { useDeveloperMode } from "../../../lib/developerMode";
import { PLUGIN_STORE_SECTIONS, type PluginStoreSectionId } from "../../../lib/pluginStoreCatalog";
import type { MarketplaceMyPublish } from "../../../lib/types";
import { cn } from "../../../lib/utils";
import { domainViews, viewSlot } from "../../../hooks/domainViews";
import type { ScopedPublishesState } from "../../../hooks/useScopedPublishes";
import { buildPublishGroupMap } from "../../../lib/publishHelpers";
import { Button, EmptyState, StatusDot } from "../../ui";
import { WorkspaceCatalogGrid } from "../../ui/WorkspaceCatalogGrid";
import {
  WorkspaceCategoryPills,
  WorkspaceFilterBar,
  type WorkspaceFilterPill,
} from "../../ui/WorkspaceFilterBar";
import { useWorkspaceSearchAndTabs } from "../../ui/useWorkspaceSearchAndTabs";
import { PluginBrandIcon } from "./PluginBrandIcon";
import {
  MyPluginCard,
  type MyPluginsFilterId,
  type PluginSourceKind,
  type StoreHomeItem,
  StorePluginCard,
} from "./PluginStoreCards";

const MyPublishesSection = viewSlot(async () => (await domainViews().publish()).MyPublishesSection);
const PublishStatusBadge = viewSlot(async () => (await domainViews().publish()).PublishStatusBadge);

export type { MyPluginsFilterId, PluginSourceKind, StoreHomeItem };

export type PluginStoreFilterId = PluginStoreSectionId | "community";

export interface PluginStoreHomeProps {
  items: readonly StoreHomeItem[];
  loading: boolean;
  searchQuery: string;
  installedOnly: boolean;
  /** 由外层 PluginsWorkspaceView 接管单层二级顶栏时隐藏内层重复顶栏。 */
  hideMyPluginsHeader?: boolean;
  activeSection: PluginStoreFilterId | "all";
  onSectionChange: (section: PluginStoreFilterId | "all") => void;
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
  /** 社区插件发布状态（用于「我发布的」筛选视图与普通卡片轻量发布状态徽章）。 */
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

const SOURCE_KIND_RANK: Record<PluginSourceKind, number> = {
  custom: 0,
  store: 1,
  builtin: 2,
};

function MyPluginsEntryCard({
  installedItems,
  publishes,
  onOpen,
}: {
  installedItems: readonly StoreHomeItem[];
  publishes?: ScopedPublishesState;
  onOpen: () => void;
}) {
  const previewInstalled = installedItems.slice(0, MAX_PREVIEW_ICONS);
  const overflowInstalledCount = Math.max(0, installedItems.length - MAX_PREVIEW_ICONS);
  const hasAnyBroken = installedItems.some((it) => it.broken);

  return (
    <button
      type="button"
      data-testid="my-plugins-entry-card"
      aria-label="打开我的插件"
      onClick={onOpen}
      className="oc-plugin-entry-card group flex w-full items-center justify-between gap-3 rounded-2xl px-4 py-3.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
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
            <span className="truncate text-title font-semibold text-fg">我的插件</span>
            {installedItems.length > 0 && (
              <span className="rounded-full bg-hover px-2 py-0.5 text-caption font-medium tabular-nums text-muted">
                {installedItems.length}
              </span>
            )}
            {hasAnyBroken && <StatusDot tone="warning" />}
          </span>
          <span className="truncate text-meta text-muted">
            已连接和启用的插件
            {publishes && !publishes.loading && publishes.pendingCount > 0
              ? ` · ${publishes.pendingCount} 个待审发布`
              : publishes && !publishes.loading && publishes.publishedCount > 0
                ? ` · ${publishes.publishedCount} 个社区发布`
                : ""}
          </span>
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
  );
}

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
  const [developerMode] = useDeveloperMode();

  useEffect(() => {
    void MyPublishesSection.preload();
    void PublishStatusBadge.preload();
  }, []);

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

  const hasCommunityPlugins = useMemo(
    () => items.some((it) => Boolean(it.isCommunity)),
    [items],
  );

  const availableFilterIds = useMemo<PluginStoreFilterId[]>(
    () => [
      ...(hasCommunityPlugins ? (["community"] as const) : []),
      ...PLUGIN_STORE_SECTIONS.filter((sec) => (sectionCounts.get(sec.id) ?? 0) > 0).map(
        (s) => s.id,
      ),
    ],
    [hasCommunityPlugins, sectionCounts],
  );

  const ws = useWorkspaceSearchAndTabs<PluginStoreFilterId, MyPluginsFilterId>({
    controlledSearch: searchQuery,
    controlledCategory: activeSection,
    onControlledCategoryChange: onSectionChange,
    controlledSubView: installedOnly ? "mine" : "home",
    initialMineFilter: "all",
    availableCategoryIds: availableFilterIds,
    debounceMs: 0,
  });

  const needle = ws.normalizedQuery;
  const mineFilter = ws.mineFilter;
  const effectiveSection = ws.effectiveCategory;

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

  const filterPills = useMemo<WorkspaceFilterPill<PluginStoreFilterId | "all">[]>(() => {
    const pills: WorkspaceFilterPill<PluginStoreFilterId | "all">[] = [
      { id: "all", label: "全部" },
    ];
    if (hasCommunityPlugins) {
      pills.push({ id: "community", label: "社区发布", testId: "plugin-category-community" });
    }
    for (const sec of PLUGIN_STORE_SECTIONS) {
      if ((sectionCounts.get(sec.id) ?? 0) > 0) {
        pills.push({ id: sec.id, label: sec.label });
      }
    }
    return pills;
  }, [hasCommunityPlugins, sectionCounts]);

  const publishBySlug = useMemo(
    () => buildPublishGroupMap(publishes?.items ?? []),
    [publishes?.items],
  );

  const mineFilterPills = useMemo<WorkspaceFilterPill<MyPluginsFilterId>[]>(
    () =>
      MY_PLUGIN_FILTERS.map((pill) => ({
        id: pill.id,
        label: pill.label,
        count: pill.id === "published" ? (publishes?.publishedCount ?? 0) : undefined,
        countHighlight: pill.id === "published" && (publishes?.pendingCount ?? 0) > 0,
        countTestId: pill.id === "published" ? "my-plugins-published-count" : undefined,
        testId: pill.id === "published" ? "my-plugins-published-filter-pill" : undefined,
      })),
    [publishes?.publishedCount, publishes?.pendingCount],
  );

  const filteredItems = useMemo(() => {
    if (installedOnly) return [];
    const matched = items.filter((it) => {
      if (effectiveSection === "community") {
        if (!it.isCommunity) return false;
      } else if (effectiveSection === "instant") {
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
        <div className="h-[72px] w-full animate-pulse rounded-2xl border border-border bg-surface" />
        <div className="flex items-center gap-2">
          {[0, 1, 2, 3, 4].map((i) => (
            <div key={i} className="h-8 w-16 animate-pulse rounded-full bg-skeleton" />
          ))}
        </div>
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2 md:gap-3.5">
          {[0, 1, 2, 3, 4, 5].map((i) => (
            <div
              key={i}
              className="flex items-center gap-3.5 rounded-2xl border border-border bg-surface p-4"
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

  // Secondary View: 「我的插件」（与「我的技能 / 我的专家」1:1 对称：单层顶栏 + 5 栏筛选胶囊 + 轻量发布状态徽章）
  if (installedOnly) {
    const handleClearMineSearch = () => {
      if (onClearSearch) onClearSearch();
      else onResetFilters();
    };

    const mineEmptyAction = needle ? (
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
          <Button size="sm" variant="secondary" onClick={() => ws.setMineFilter("all")}>
            查看全部插件
          </Button>
        )}
        {developerMode && onOpenQuickMcp && (
          <Button size="sm" variant="secondary" onClick={onOpenQuickMcp}>
            粘贴 MCP 地址
          </Button>
        )}
      </div>
    ) : mineFilter === "store" ? (
      <Button size="sm" variant="primary" onClick={() => onToggleInstalledOnly(false)}>
        去商店看看
      </Button>
    ) : mineFilter === "disabled" ? (
      <Button size="sm" variant="secondary" onClick={() => ws.setMineFilter("all")}>
        查看全部插件
      </Button>
    ) : (
      <div className="flex flex-wrap items-center justify-center gap-2">
        <Button size="sm" variant="primary" onClick={() => onToggleInstalledOnly(false)}>
          去挑选插件
        </Button>
        {onOpenAiAssist && (
          <Button size="sm" variant="secondary" onClick={onOpenAiAssist}>
            <Sparkles size={14} strokeWidth={1.8} aria-hidden="true" />
            <span>让 AI 帮我接入</span>
          </Button>
        )}
      </div>
    );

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
              <h2 className="truncate text-base font-semibold tracking-tight text-fg">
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

        <WorkspaceCategoryPills
          ariaLabel="我的插件筛选"
          testId="my-plugins-filter-pills"
          variant="skill"
          items={mineFilterPills}
          value={mineFilter}
          onChange={ws.setMineFilter}
        />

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
                renderItemIcon={(row, size) => (
                  <PluginBrandIcon slug={row.slug} name={row.name} size={size} />
                )}
              />
            </div>
          ) : (
            <div className="rounded-2xl border border-border bg-surface py-10">
              <EmptyState
                icon={Plug}
                title="还没有社区发布记录"
                hint="把你的自定义插件发布到社区后，可以在这里追踪审核与上架状态。"
              />
            </div>
          )
        ) : (
          <WorkspaceCatalogGrid
            items={visibleMyItems}
            getKey={(item) => item.key}
            gridTestId="plugins-workspace-grid"
            columns="two"
            empty={{
              icon: needle || mineFilter !== "all" ? SearchX : Plug,
              title: needle
                ? "没有找到匹配的插件"
                : mineFilter === "custom"
                  ? "还没有自定义插件"
                  : mineFilter === "store"
                    ? "还没有从商店安装的插件"
                    : mineFilter === "disabled"
                      ? "当前没有已停用的插件"
                      : "还没有已连接的插件",
              hint: needle
                ? `在我的插件中没有找到包含「${ws.trimmedQuery}」的项目。`
                : mineFilter === "custom"
                  ? developerMode
                    ? "通过 AI 帮我接入、粘贴 MCP 地址或导入 OpenAPI 添加的插件会显示在这里。"
                    : "通过「让 AI 帮我接入」添加的自定义插件会显示在这里。"
                  : mineFilter === "store"
                    ? "去插件商店挑选常用工具，点一下 + 即可一键启用。"
                    : mineFilter === "disabled"
                      ? "关闭某个插件的开关后，它会收纳到这里，随时可以重新启用。"
                      : "返回推荐列表挑选常用插件，点一下 + 即可一键启用，或让 AI 帮你接入自定义工具。",
              action: mineEmptyAction,
            }}
            renderItem={(item) => {
              const publishSlug = item.publishSlug ?? item.key;
              const publishGroup = publishBySlug.get(publishSlug);
              return (
                <MyPluginCard
                  item={item}
                  publishBadge={
                    publishGroup ? (
                      <PublishStatusBadge group={publishGroup} slug={publishSlug} />
                    ) : undefined
                  }
                  onOpenDetail={onOpenDetail}
                  onToggleEnabled={onToggleEnabled}
                />
              );
            }}
          />
        )}
      </div>
    );
  }

  if (items.length === 0) {
    return (
      <div className="rounded-2xl border border-border bg-surface py-10">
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
  return (
    <div className="flex flex-col gap-6 pb-6">
      {/* 顶部「我的插件」独立入口卡（与「我的技能」1:1 对称） */}
      {!needle && (
        <MyPluginsEntryCard
          installedItems={installedItems}
          publishes={publishes}
          onOpen={() => onToggleInstalledOnly(true)}
        />
      )}

      {/* 「推荐」区块头 + 分类胶囊 + 双列卡片流 */}
      <section aria-label={needle ? "搜索结果" : "推荐插件"} className="flex flex-col gap-3.5">
        {!needle ? (
          <WorkspaceFilterBar
            leading={
              <h2 className="px-0.5 text-base font-semibold tracking-tight text-fg">推荐</h2>
            }
            pills={
              filterPills.length > 2
                ? {
                    ariaLabel: "插件分类筛选",
                    variant: "plugin",
                    items: filterPills,
                    value: effectiveSection,
                    onChange: onSectionChange,
                  }
                : undefined
            }
          />
        ) : (
          <WorkspaceFilterBar
            headerClassName="px-0.5"
            leading={
              <h2 className="text-title font-semibold text-fg">
                搜索结果（{filteredItems.length}）
              </h2>
            }
            trailing={
              <Button size="sm" variant="ghost" onClick={onResetFilters}>
                清除搜索
              </Button>
            }
          />
        )}

        <WorkspaceCatalogGrid
          items={filteredItems}
          getKey={(item) => item.key}
          gridTestId="plugins-workspace-grid"
          columns="two"
          empty={{
            icon: SearchX,
            title: "没有找到匹配的插件",
            hint: needle
              ? `没有名称或功能包含「${ws.trimmedQuery}」的插件，也可以直接让 AI 帮你查找接入。`
              : "当前分类下暂时没有插件。",
            action: (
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
            ),
          }}
          renderItem={(item) => (
            <StorePluginCard
              item={item}
              onOpenDetail={onOpenDetail}
              onQuickConnect={onQuickConnect}
              onToggleEnabled={onToggleEnabled}
            />
          )}
        />
      </section>

      {/* 底部温暖自然的 AI 协作引导条 */}
      {(onOpenAiAssist || (developerMode && onOpenQuickMcp)) && (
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
            {developerMode && onOpenQuickMcp && (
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
