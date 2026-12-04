import {
  ChevronRight,
  MoreHorizontal,
  Plug,
  Plus,
  SearchX,
  SlidersHorizontal,
  Store,
} from "lucide-react";
import { useMemo } from "react";
import {
  PLUGIN_STORE_SECTIONS,
  type PluginStoreMeta,
  type PluginStoreSectionId,
} from "../../../lib/pluginStoreCatalog";
import { cn } from "../../../lib/utils";
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  EmptyState,
  StatusDot,
  type StatusTone,
  Tooltip,
} from "../../ui";
import { PluginBrandIcon } from "./PluginBrandIcon";

export interface StoreHomeItem {
  key: string;
  meta: PluginStoreMeta;
  /** Consumer-facing display name (from catalog or sanitized server label). */
  label: string;
  /** Concise 1-line plain-language summary. */
  tagline: string;
  /** Full description used for search matching. */
  searchHaystack: string;
  connected: boolean;
  enabled: boolean;
  enablementKnown: boolean;
  canConnect: boolean;
  broken: boolean;
  statusLabel: string;
  statusTone: StatusTone;
  /** Can be toggled via overflow menu (enabled/disabled). */
  canToggle?: boolean;
}

export interface PluginStoreHomeProps {
  items: readonly StoreHomeItem[];
  loading: boolean;
  searchQuery: string;
  installedOnly: boolean;
  activeSection: PluginStoreSectionId | "all";
  onSectionChange: (section: PluginStoreSectionId | "all") => void;
  onToggleInstalledOnly: (next: boolean) => void;
  onResetFilters: () => void;
  onOpenDetail: (key: string) => void;
  onQuickConnect: (item: StoreHomeItem) => void;
  onToggleEnabled?: (item: StoreHomeItem, enabled: boolean) => void;
  onOpenMarketplace?: () => void;
  onOpenDeveloperDrawer?: () => void;
}

const MAX_INSTALLED_TILES = 8;

export function PluginStoreHome({
  items,
  loading,
  searchQuery,
  installedOnly,
  activeSection,
  onSectionChange,
  onToggleInstalledOnly,
  onResetFilters,
  onOpenDetail,
  onQuickConnect,
  onToggleEnabled,
  onOpenMarketplace,
  onOpenDeveloperDrawer,
}: PluginStoreHomeProps) {
  const needle = searchQuery.trim().toLowerCase();

  const installedItems = useMemo(
    () =>
      items
        .filter((it) => it.connected)
        .sort((a, b) => Number(b.broken) - Number(a.broken)),
    [items],
  );

  const sectionCounts = useMemo(() => {
    const counts = new Map<PluginStoreSectionId, number>();
    for (const sec of PLUGIN_STORE_SECTIONS) counts.set(sec.id, 0);
    for (const it of items) {
      if (it.meta.popular) {
        counts.set("popular", (counts.get("popular") ?? 0) + 1);
      }
      counts.set(it.meta.section, (counts.get(it.meta.section) ?? 0) + 1);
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
    return items.filter((it) => {
      if (installedOnly && !it.connected) return false;
      if (effectiveSection === "popular") {
        if (!it.meta.popular) return false;
      } else if (effectiveSection !== "all" && it.meta.section !== effectiveSection) {
        return false;
      }
      if (needle) {
        if (!it.searchHaystack.includes(needle)) return false;
      }
      return true;
    });
  }, [items, installedOnly, effectiveSection, needle]);

  const groupedSections = useMemo(() => {
    const isDefaultAllView = !needle && !installedOnly && effectiveSection === "all";
    if (!isDefaultAllView) {
      return [
        {
          id: installedOnly ? "installed" : effectiveSection,
          label: installedOnly
            ? `已安装 (${filteredItems.length})`
            : effectiveSection === "all"
              ? `搜索结果 (${filteredItems.length})`
              : PLUGIN_STORE_SECTIONS.find((s) => s.id === effectiveSection)?.label ?? "插件",
          items: filteredItems,
          canDrillIn: false,
        },
      ];
    }

    const groups: Array<{
      id: PluginStoreSectionId;
      label: string;
      items: StoreHomeItem[];
      canDrillIn: boolean;
    }> = [];

    const popularItems = filteredItems.filter((it) => it.meta.popular);
    const placedKeys = new Set<string>();
    if (popularItems.length > 0) {
      for (const it of popularItems) placedKeys.add(it.key);
      groups.push({
        id: "popular",
        label: "热门",
        items: popularItems,
        canDrillIn: true,
      });
    }

    for (const sec of PLUGIN_STORE_SECTIONS) {
      if (sec.id === "popular") continue;
      const bucket = filteredItems.filter(
        (it) => it.meta.section === sec.id && !placedKeys.has(it.key),
      );
      if (bucket.length > 0) {
        for (const it of bucket) placedKeys.add(it.key);
        groups.push({
          id: sec.id,
          label: sec.label,
          items: bucket,
          canDrillIn: true,
        });
      }
    }

    const leftovers = filteredItems.filter((it) => !placedKeys.has(it.key));
    if (leftovers.length > 0) {
      groups.push({
        id: "dev-data",
        label: "更多插件",
        items: leftovers,
        canDrillIn: false,
      });
    }
    return groups;
  }, [filteredItems, needle, installedOnly, effectiveSection]);

  if (loading) {
    return (
      <div className="flex flex-col gap-6" data-testid="plugins-store-skeleton">
        <div className="flex flex-col gap-3">
          <div className="h-4 w-20 animate-pulse rounded-md bg-skeleton" />
          <div className="flex items-center gap-3 overflow-hidden">
            {[0, 1, 2, 3, 4].map((i) => (
              <div
                key={i}
                className="size-14 shrink-0 animate-pulse rounded-2xl border border-border bg-surface/80"
              />
            ))}
          </div>
        </div>
        <div className="grid grid-cols-1 gap-2 md:grid-cols-2 md:gap-x-6">
          {[0, 1, 2, 3, 4, 5].map((i) => (
            <div
              key={i}
              className="flex items-center gap-3.5 rounded-2xl p-2.5"
            >
              <div className="size-12 shrink-0 animate-pulse rounded-xl bg-skeleton" />
              <div className="flex flex-1 flex-col gap-2">
                <div className="h-4 w-28 animate-pulse rounded-md bg-skeleton" />
                <div className="h-3.5 w-48 animate-pulse rounded-md bg-skeleton" />
              </div>
            </div>
          ))}
        </div>
      </div>
    );
  }

  if (items.length === 0) {
    return (
      <div className="rounded-2xl border border-border bg-surface py-8">
        <EmptyState
          icon={Plug}
          title="还没有可用插件"
          hint="可以从能力市场探索常用应用，或前往右上角高级设置添加自定义服务。"
          action={
            onOpenMarketplace ? (
              <Button size="sm" variant="primary" onClick={onOpenMarketplace}>
                <Store size={14} strokeWidth={1.75} aria-hidden="true" />
                <span>去能力市场看看</span>
              </Button>
            ) : undefined
          }
        />
      </div>
    );
  }

  const visibleInstalledTiles = installedItems.slice(0, MAX_INSTALLED_TILES);
  const overflowInstalledCount = Math.max(0, installedItems.length - MAX_INSTALLED_TILES);
  const showInstalledStrip = !needle && !installedOnly && installedItems.length > 0;

  return (
    <div className="flex flex-col gap-7 pb-4">
      {/* 顶部「已安装 >」品牌图标横排（复刻 Codex 首页视觉节奏） */}
      {showInstalledStrip && (
        <section
          aria-label="已安装插件"
          data-testid="plugins-installed-strip"
          className="flex flex-col gap-3"
        >
          <button
            type="button"
            aria-label="查看全部已安装插件"
            onClick={() => onToggleInstalledOnly(true)}
            className="group inline-flex w-fit items-center gap-1 rounded-lg py-0.5 text-section font-semibold text-muted transition-colors hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <span>已安装</span>
            <ChevronRight
              size={15}
              strokeWidth={2}
              aria-hidden="true"
              className="text-faint transition-transform group-hover:translate-x-0.5 group-hover:text-fg"
            />
          </button>

          <div className="no-scrollbar -mx-1 flex items-center gap-3 overflow-x-auto px-1 py-1">
            {visibleInstalledTiles.map((item) => (
              <Tooltip
                key={item.key}
                content={
                  item.broken
                    ? `${item.label}（需重新授权）`
                    : !item.enabled
                      ? `${item.label}（已停用）`
                      : item.label
                }
                side="bottom"
              >
                <button
                  type="button"
                  data-installed-tile={item.key}
                  aria-label={`打开已安装插件「${item.label}」`}
                  onClick={() => onOpenDetail(item.key)}
                  className={cn(
                    "oc-plugin-installed-tile relative flex size-14 shrink-0 items-center justify-center rounded-2xl p-0.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    !item.enabled && "opacity-55",
                  )}
                >
                  <PluginBrandIcon
                    slug={item.key}
                    name={item.label}
                    brandKey={item.meta.brandKey}
                    size="lg"
                    className="size-full border-0 shadow-none"
                  />
                  {item.broken && (
                    <span
                      aria-hidden="true"
                      className="absolute -right-0.5 -top-0.5 flex size-4 items-center justify-center rounded-full bg-surface shadow-soft"
                    >
                      <StatusDot tone="warning" />
                    </span>
                  )}
                </button>
              </Tooltip>
            ))}

            {overflowInstalledCount > 0 && (
              <button
                type="button"
                aria-label={`查看其余 ${overflowInstalledCount} 个已安装插件`}
                onClick={() => onToggleInstalledOnly(true)}
                className="oc-plugin-installed-tile flex size-14 shrink-0 items-center justify-center rounded-2xl bg-hover text-section font-semibold text-muted hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                +{overflowInstalledCount}
              </button>
            )}
          </div>
        </section>
      )}

      {/* 轻盈分类筛选条（仅当不在「已安装」过滤态且无搜索词时展示） */}
      {!installedOnly && !needle && filterPills.length > 2 && (
        <div
          className="no-scrollbar -mx-1 flex items-center gap-1.5 overflow-x-auto px-1"
          role="group"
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
                    ? "bg-primary font-medium text-primary-fg shadow-soft"
                    : "bg-surface text-muted ring-1 ring-inset ring-border hover:bg-hover hover:text-fg",
                )}
              >
                {pill.label}
              </button>
            );
          })}
        </div>
      )}

      {/* 「已安装」视图的返回提示条 */}
      {installedOnly && (
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <h3 className="text-title font-semibold text-fg">
              已安装（{filteredItems.length}）
            </h3>
          </div>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => onToggleInstalledOnly(false)}
          >
            浏览全部插件
          </Button>
        </div>
      )}

      {/* 分组插件列表（复刻 Codex 清爽无框轻列表 + 右侧极简 + / ···） */}
      {filteredItems.length === 0 ? (
        <div className="rounded-2xl border border-border bg-surface py-8">
          <EmptyState
            icon={SearchX}
            title="没有找到匹配的插件"
            hint={
              needle
                ? `没有名称或功能包含「${searchQuery.trim()}」的插件。`
                : installedOnly
                  ? "还没有已安装的插件，去下方挑选常用应用一键接入吧。"
                  : "当前分类下暂时没有插件。"
            }
            action={
              <Button size="sm" variant="secondary" onClick={onResetFilters}>
                清除筛选
              </Button>
            }
          />
        </div>
      ) : (
        <div className="flex flex-col gap-7" data-testid="plugins-workspace-grid">
          {groupedSections.map((group) => (
            <section
              key={group.id}
              aria-label={group.label}
              className="flex flex-col gap-2"
            >
              {!installedOnly && (
                <div className="flex items-center justify-between gap-2 px-1">
                  {group.canDrillIn ? (
                    <button
                      type="button"
                      onClick={() => onSectionChange(group.id as PluginStoreSectionId)}
                      className="group inline-flex items-center gap-1 rounded-lg py-0.5 text-section font-semibold text-muted transition-colors hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <span>{group.label}</span>
                      <ChevronRight
                        size={15}
                        strokeWidth={2}
                        aria-hidden="true"
                        className="text-faint transition-transform group-hover:translate-x-0.5 group-hover:text-fg"
                      />
                    </button>
                  ) : (
                    <h3 className="text-section font-semibold text-muted">
                      {group.label}
                    </h3>
                  )}
                </div>
              )}

              <ul className="grid grid-cols-1 gap-1 md:grid-cols-2 md:gap-x-5 md:gap-y-1.5">
                {group.items.map((item) => (
                  <li
                    key={item.key}
                    data-plugin-card={item.key}
                    className="oc-plugin-store-row group relative flex items-center gap-3.5 rounded-2xl px-2.5 py-2.5"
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
                        className={cn(!item.enabled && "opacity-60")}
                      />
                      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                        <span className="flex min-w-0 items-center gap-2">
                          <span className="truncate text-section font-semibold text-fg">
                            {item.label}
                          </span>
                          {item.broken && (
                            <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-warning-soft px-2 py-0.5 text-caption font-medium text-warning">
                              <StatusDot tone="warning" />
                              <span>需重新授权</span>
                            </span>
                          )}
                          {!item.broken && item.connected && !item.enabled && (
                            <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-hover px-2 py-0.5 text-caption font-medium text-faint">
                              已停用
                            </span>
                          )}
                        </span>
                        <span className="line-clamp-1 text-meta text-muted">
                          {item.tagline}
                        </span>
                      </span>
                    </button>

                    {/* 右侧极简动作：已安装显示 ···，未安装显示 + */}
                    {item.connected ? (
                      <DropdownMenu modal={false}>
                        <DropdownMenuTrigger asChild>
                          <button
                            type="button"
                            aria-label={`管理「${item.label}」`}
                            title={`管理「${item.label}」`}
                            className="oc-btn-tactile flex size-9 shrink-0 items-center justify-center rounded-full text-muted transition-colors hover:bg-hover hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:size-11"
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
                        onClick={() =>
                          item.canConnect
                            ? onQuickConnect(item)
                            : onOpenDetail(item.key)
                        }
                        aria-label={`安装「${item.label}」`}
                        title={`安装「${item.label}」`}
                        className="oc-btn-tactile flex size-9 shrink-0 items-center justify-center rounded-full text-muted transition-colors hover:bg-hover hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:size-11"
                      >
                        <Plus size={19} strokeWidth={1.85} aria-hidden="true" />
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      )}

      {/* 底部安静的扩展入口：不抢主视觉，保留探索市场与开发者自定义能力 */}
      {(onOpenMarketplace || onOpenDeveloperDrawer) && (
        <footer className="mt-2 flex flex-wrap items-center justify-between gap-3 border-t border-border/70 pt-4 text-meta text-muted">
          <span>没找到想要的应用？</span>
          <div className="flex flex-wrap items-center gap-2">
            {onOpenMarketplace && (
              <Button variant="ghost" size="sm" onClick={onOpenMarketplace}>
                <Store size={14} strokeWidth={1.75} aria-hidden="true" />
                <span>探索能力市场</span>
              </Button>
            )}
            {onOpenDeveloperDrawer && (
              <Button
                variant="ghost"
                size="sm"
                data-testid="plugins-open-developer-footer"
                onClick={onOpenDeveloperDrawer}
              >
                <SlidersHorizontal size={14} strokeWidth={1.75} aria-hidden="true" />
                <span>自定义接入</span>
              </Button>
            )}
          </div>
        </footer>
      )}
    </div>
  );
}
