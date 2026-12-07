import { AlertTriangle, ArrowUpCircle, SearchX, Sparkles, Trash2 } from "lucide-react";
import { useMemo } from "react";
import type { MarketplaceMyPublish } from "../../lib/types";
import { cn } from "../../lib/utils";
import { MyPublishesSection, type ScopedPublishesState } from "../publish";
import { Button, Spinner, Switch, Tooltip } from "../ui";
import { WorkspaceCatalogGrid } from "../ui/WorkspaceCatalogGrid";
import { WorkspaceCategoryPills, type WorkspaceFilterPill } from "../ui/WorkspaceFilterBar";
import { SkillAppIcon } from "./SkillDetailModal";
import type { MineSkillFilter, StoreSkillItem } from "./skillsWorkspaceCatalog";

const MY_SKILL_FILTERS: ReadonlyArray<{ id: MineSkillFilter; label: string }> = [
  { id: "all", label: "全部" },
  { id: "created", label: "我创建的" },
  { id: "hub", label: "市场安装" },
  { id: "disabled", label: "已停用" },
  { id: "published", label: "我发布的" },
];

export interface MySkillsViewProps {
  items: readonly StoreSkillItem[];
  searchQuery: string;
  mineFilter: MineSkillFilter;
  busySlugs: ReadonlySet<string>;
  publishes: ScopedPublishesState;
  onMineFilterChange: (next: MineSkillFilter) => void;
  onClearSearch: () => void;
  onBackToStore: () => void;
  onOpenCreate: () => void;
  onSelectItem: (id: string) => void;
  onToggleSkillEnabled: (item: StoreSkillItem, checked: boolean) => void;
  onUpgradeSkill: (item: StoreSkillItem) => void;
  onUninstallSkill: (item: StoreSkillItem) => void;
  onPublishNew: () => void;
  onEditAndResubmit: (row: MarketplaceMyPublish) => void;
}

export function MySkillsView({
  items,
  searchQuery,
  mineFilter,
  busySlugs,
  publishes,
  onMineFilterChange,
  onClearSearch,
  onBackToStore,
  onOpenCreate,
  onSelectItem,
  onToggleSkillEnabled,
  onUpgradeSkill,
  onUninstallSkill,
  onPublishNew,
  onEditAndResubmit,
}: MySkillsViewProps) {
  const needle = searchQuery.trim();

  const filterPills = useMemo<WorkspaceFilterPill<MineSkillFilter>[]>(
    () =>
      MY_SKILL_FILTERS.map((pill) => ({
        id: pill.id,
        label: pill.label,
        count: pill.id === "published" ? publishes.publishedCount : undefined,
        countTestId: pill.id === "published" ? "my-skills-published-count" : undefined,
        testId: pill.id === "published" ? "my-skills-published-filter-pill" : undefined,
      })),
    [publishes.publishedCount],
  );

  return (
    <>
      <WorkspaceCategoryPills
        ariaLabel="我的技能筛选"
        testId="my-skills-filter-pills"
        variant="skill"
        items={filterPills}
        value={mineFilter}
        onChange={onMineFilterChange}
      />

      {mineFilter === "published" ? (
        <MyPublishesSection
          kind="skill"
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
      ) : (
        <>
          {mineFilter === "all" && publishes.items.length > 0 && !needle && (
            <MyPublishesSection
              kind="skill"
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
          )}

          <WorkspaceCatalogGrid
            items={items}
            getKey={(item) => item.id}
            gridTestId="my-skills-list"
            columns="two"
            empty={{
              icon: needle || mineFilter !== "all" ? SearchX : Sparkles,
              wrapperClassName: "oc-skill-store-card py-8",
              title: needle
                ? "没有匹配的技能"
                : mineFilter !== "all"
                  ? "当前筛选下没有技能"
                  : "还没有我的技能",
              hint: needle
                ? `在我的技能中没有找到包含「${needle}」的条目。`
                : mineFilter === "created"
                  ? "你还没有自建技能，可点击右上角「管理」立即创建。"
                  : mineFilter === "hub"
                    ? "还没有安装任何市场技能，去技能商店逛逛吧。"
                    : mineFilter === "disabled"
                      ? "当前没有已停用的技能。"
                      : "去技能商店一键安装常用技能，或点击右上角「管理」创建你的第一个专属技能。",
              action: needle ? (
                <Button variant="secondary" size="sm" onClick={onClearSearch}>
                  清除搜索
                </Button>
              ) : mineFilter !== "all" ? (
                <Button variant="secondary" size="sm" onClick={() => onMineFilterChange("all")}>
                  查看全部技能
                </Button>
              ) : (
                <div className="flex flex-wrap items-center gap-2">
                  <Button variant="primary" size="sm" onClick={onBackToStore}>
                    去技能商店看看
                  </Button>
                  <Button variant="secondary" size="sm" onClick={onOpenCreate}>
                    从零新建技能
                  </Button>
                </div>
              ),
            }}
            renderItem={(item) => {
              const busy = busySlugs.has(item.id);
              const isWritableLocal = item.writable && !item.isHub;
              const sourceLabel = item.isHub ? "社区" : item.writable ? "自建" : "内置";
              return (
                <li
                  data-my-skill-card={item.slug}
                  data-interactive="true"
                  className={cn(
                    "oc-skill-store-card flex flex-col gap-2.5 px-4 py-3.5",
                    item.isRevoked && "border-danger/35",
                    item.isUnlisted && "border-warning/35",
                  )}
                >
                  <div className="flex items-center gap-3.5">
                    <button
                      type="button"
                      onClick={() => onSelectItem(item.id)}
                      aria-haspopup="dialog"
                      aria-label={`查看 ${item.displayName}`}
                      className="flex min-w-0 flex-1 items-center gap-3.5 rounded-xl text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <SkillAppIcon skill={item.metaInput} size="md" />
                      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                        <span className="flex flex-wrap items-center gap-1.5">
                          <span className="truncate text-title font-semibold leading-snug tracking-tight text-fg">
                            {item.displayName}
                          </span>
                          <span
                            data-testid={`my-skill-source-${item.slug}`}
                            className="inline-flex shrink-0 items-center rounded-md bg-hover px-1.5 py-0.5 text-micro font-medium text-muted"
                          >
                            {sourceLabel}
                          </span>
                          {item.hasUpdate && (
                            <span
                              data-testid={`skill-update-badge-${item.slug}`}
                              className="inline-flex shrink-0 items-center gap-0.5 rounded-full border border-accent/30 bg-accent-soft px-2 py-0.5 text-micro font-medium text-accent"
                            >
                              <ArrowUpCircle size={10} strokeWidth={2} aria-hidden="true" />
                              <span>
                                有新版本{item.latestVersion ? ` v${item.latestVersion}` : ""}
                              </span>
                            </span>
                          )}
                          {item.isRemovedFromStore && (
                            <span
                              data-testid={`skill-listing-warning-badge-${item.slug}`}
                              className={cn(
                                "inline-flex shrink-0 items-center gap-0.5 rounded-full border px-2 py-0.5 text-micro font-medium",
                                item.isRevoked
                                  ? "border-danger/30 bg-danger-soft text-danger"
                                  : "border-warning/30 bg-warning-soft text-warning",
                              )}
                            >
                              <AlertTriangle size={10} strokeWidth={2} aria-hidden="true" />
                              <span>{item.isRevoked ? "已撤销" : "已下架"}</span>
                            </span>
                          )}
                        </span>
                        <span className="line-clamp-2 text-meta leading-relaxed text-muted">
                          {item.summary}
                        </span>
                      </span>
                    </button>

                    <div className="flex shrink-0 items-center gap-1.5 pl-1">
                      {isWritableLocal ? (
                        <Switch
                          checked={item.enabled}
                          disabled={busy}
                          onCheckedChange={(checked) => onToggleSkillEnabled(item, checked)}
                          aria-label={
                            item.enabled ? `停用 ${item.displayName}` : `启用 ${item.displayName}`
                          }
                          className="oc-skill-emerald-switch"
                        />
                      ) : item.isHub ? (
                        <>
                          {item.hasUpdate && (
                            <Button
                              size="sm"
                              variant="primary"
                              disabled={busy}
                              data-testid={`skill-update-btn-${item.slug}`}
                              aria-label={`更新 ${item.displayName}`}
                              onClick={() => onUpgradeSkill(item)}
                              className="h-7 gap-1 rounded-full px-2.5 text-caption"
                            >
                              {busy ? (
                                <Spinner size={12} />
                              ) : (
                                <ArrowUpCircle size={12} aria-hidden="true" />
                              )}
                              <span>更新</span>
                            </Button>
                          )}
                          <Button
                            size="sm"
                            variant="secondary"
                            disabled={busy}
                            data-testid={`my-skill-uninstall-${item.slug}`}
                            aria-label={`卸载 ${item.displayName}`}
                            onClick={() => onUninstallSkill(item)}
                            className={cn(
                              "h-7 gap-1 rounded-full px-2.5 text-caption",
                              item.isRemovedFromStore
                                ? "border-danger/35 text-danger hover:bg-danger-soft/70 hover:text-danger"
                                : "text-muted hover:text-danger",
                            )}
                          >
                            {busy ? <Spinner size={12} /> : <Trash2 size={12} aria-hidden="true" />}
                            <span>卸载</span>
                          </Button>
                        </>
                      ) : (
                        <Tooltip content="系统内置技能，默认可用" side="left">
                          <span className="inline-flex items-center">
                            <Switch
                              checked={item.enabled}
                              disabled
                              aria-label={`${item.displayName}（系统内置）`}
                              className="oc-skill-emerald-switch"
                            />
                          </span>
                        </Tooltip>
                      )}
                    </div>
                  </div>

                  {item.isRemovedFromStore && (
                    <div
                      data-testid={`skill-listing-warning-${item.slug}`}
                      className={cn(
                        "flex items-center gap-2 rounded-xl border px-3 py-1.5 text-caption",
                        item.isRevoked
                          ? "border-danger/25 bg-danger-soft/60 text-danger"
                          : "border-warning/25 bg-warning-soft/60 text-warning",
                      )}
                    >
                      <AlertTriangle
                        size={13}
                        strokeWidth={1.9}
                        className="shrink-0"
                        aria-hidden="true"
                      />
                      <span className="min-w-0 flex-1">
                        {item.isRevoked
                          ? "该技能已被管理员撤销（可能存在安全或合规风险），建议立即卸载。"
                          : "该技能已被作者下架，不再提供更新与维护，建议评估后卸载。"}
                      </span>
                    </div>
                  )}
                </li>
              );
            }}
          />
        </>
      )}
    </>
  );
}
