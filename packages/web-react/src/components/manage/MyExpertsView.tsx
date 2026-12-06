import {
  ArrowUpCircle,
  ChevronRight,
  MessageSquare,
  SearchX,
  Sparkles,
  UserPlus,
  Users,
} from "lucide-react";
import type { MarketplaceMyPublish } from "../../lib/types";
import { cn } from "../../lib/utils";
import { MyPublishesSection, type ScopedPublishesState } from "../publish";
import { Button, EmptyState, Spinner } from "../ui";
import { ExpertAvatar } from "../ui/ExpertAvatar";
import type { ExpertStoreItem } from "./ExpertDetailView";

export type MyExpertsFilterId = "all" | "private" | "community" | "official" | "published";

const MY_EXPERT_FILTERS: ReadonlyArray<{ id: MyExpertsFilterId; label: string }> = [
  { id: "all", label: "全部" },
  { id: "private", label: "我创建的" },
  { id: "community", label: "社区安装" },
  { id: "official", label: "官方内置" },
  { id: "published", label: "我发布的" },
];

export interface MyExpertsViewProps {
  items: readonly ExpertStoreItem[];
  currentAgentId: string;
  searchQuery: string;
  mineFilter: MyExpertsFilterId;
  onMineFilterChange: (next: MyExpertsFilterId) => void;
  onClearSearch: () => void;
  onBackToStore: () => void;
  onOpenDetail: (slug: string) => void;
  onQuickChat: (slug: string) => void;
  onUpdateExpert: (item: ExpertStoreItem) => void;
  onOpenAiCreate?: () => void;
  onOpenManualCreate: () => void;
  isQuickChatReady: (item: ExpertStoreItem) => boolean;
  quickChatBtnClassName: string;
  summoning: boolean;
  summoningTargetKey: string | null;
  updating: boolean;
  publishes: ScopedPublishesState;
  onPublishNew: () => void;
  onEditAndResubmit: (row: MarketplaceMyPublish) => void;
}

function resolveIdentityBadge(item: ExpertStoreItem): { label: string; className: string } {
  if (item.isDefault) {
    return { label: "默认", className: "bg-accent-soft text-accent" };
  }
  if (item.source === "private") {
    return { label: "私用", className: "bg-hover text-muted" };
  }
  if (item.preset) {
    return { label: "官方", className: "bg-hover text-muted" };
  }
  return { label: "社区", className: "bg-hover text-muted" };
}

export function MyExpertsView({
  items,
  currentAgentId,
  searchQuery,
  mineFilter,
  onMineFilterChange,
  onClearSearch,
  onBackToStore,
  onOpenDetail,
  onQuickChat,
  onUpdateExpert,
  onOpenAiCreate,
  onOpenManualCreate,
  isQuickChatReady,
  quickChatBtnClassName,
  summoning,
  summoningTargetKey,
  updating,
  publishes,
  onPublishNew,
  onEditAndResubmit,
}: MyExpertsViewProps) {
  const needle = searchQuery.trim();
  const showCompactPublishes =
    mineFilter === "all" && !needle && (publishes.items.length > 0 || Boolean(publishes.error));

  return (
    <div className="flex flex-col gap-4 pb-6" data-testid="my-experts-view">
      <fieldset
        aria-label="我的专家筛选"
        data-testid="my-experts-filter-pills"
        className="no-scrollbar m-0 flex min-w-0 items-center gap-1.5 overflow-x-auto border-0 p-0 pb-0.5"
      >
        {MY_EXPERT_FILTERS.map((pill) => {
          const active = mineFilter === pill.id;
          const publishCount = pill.id === "published" ? publishes.publishedCount : 0;
          const hasPending = pill.id === "published" && publishes.pendingCount > 0;
          return (
            <button
              key={pill.id}
              type="button"
              data-active={active ? "true" : undefined}
              data-testid={
                pill.id === "published"
                  ? "my-experts-published-filter-pill"
                  : `my-experts-filter-${pill.id}`
              }
              aria-pressed={active}
              onClick={() => onMineFilterChange(pill.id)}
              className="oc-skill-cat-pill inline-flex items-center gap-1.5 outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-10"
            >
              <span>{pill.label}</span>
              {publishCount > 0 && (
                <span
                  data-testid="my-experts-published-count"
                  className={cn(
                    "inline-flex min-w-4 items-center justify-center rounded-full px-1.5 text-micro font-medium tabular-nums",
                    hasPending ? "bg-accent-soft text-accent" : "bg-hover text-muted",
                  )}
                >
                  {publishCount}
                </span>
              )}
            </button>
          );
        })}
      </fieldset>

      {mineFilter === "published" ? (
        <div data-testid="my-experts-publishes-section">
          <MyPublishesSection
            kind="agent"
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
        <>
          {showCompactPublishes && (
            <div data-testid="my-experts-publishes-summary">
              <MyPublishesSection
                kind="agent"
                variant="compact"
                items={publishes.items}
                loading={publishes.loading}
                error={publishes.error}
                busyVersionId={publishes.busyVersionId}
                busySlug={publishes.busySlug}
                onRefresh={() => void publishes.refresh()}
                onPublishNew={onPublishNew}
                onViewAll={() => onMineFilterChange("published")}
                onEditAndResubmit={onEditAndResubmit}
                onWithdraw={(row) => void publishes.withdraw(row)}
                onUnlist={(row) => void publishes.unlist(row)}
              />
            </div>
          )}

          {items.length === 0 ? (
            <div className="oc-skill-store-card py-10">
              <EmptyState
                icon={needle || mineFilter !== "all" ? SearchX : Users}
                title={
                  needle
                    ? "没有找到匹配的专家"
                    : mineFilter === "private"
                      ? "还没有自建私用专家"
                      : mineFilter === "community"
                        ? "还没有从社区安装的专家"
                        : mineFilter === "official"
                          ? "当前没有可用的官方内置专家"
                          : "还没有我的专家"
                }
                hint={
                  needle
                    ? `在我的专家中没有找到包含「${needle}」的条目。`
                    : mineFilter === "private"
                      ? "你可以让 AI 帮你定制专属角色，或手动新建私用专家。"
                      : mineFilter === "community"
                        ? "去专家商店挑选各领域社区专家，召唤时会自动安装到这里。"
                        : mineFilter === "official"
                          ? "可以切换查看全部可用专家，或返回商店探索。"
                          : "返回专家商店一键召唤常用专家，或创建你的第一个专属私用专家。"
                }
                action={
                  needle ? (
                    <Button size="sm" variant="secondary" onClick={onClearSearch}>
                      清除搜索
                    </Button>
                  ) : mineFilter === "private" ? (
                    <div className="flex flex-wrap items-center justify-center gap-2">
                      {onOpenAiCreate && (
                        <Button size="sm" variant="primary" onClick={onOpenAiCreate}>
                          <Sparkles size={14} strokeWidth={1.8} aria-hidden="true" />
                          <span>让 AI 帮我定制</span>
                        </Button>
                      )}
                      <Button
                        size="sm"
                        variant={onOpenAiCreate ? "secondary" : "primary"}
                        onClick={onOpenManualCreate}
                      >
                        <UserPlus size={14} strokeWidth={1.8} aria-hidden="true" />
                        <span>手动新建私用专家</span>
                      </Button>
                    </div>
                  ) : mineFilter === "community" ? (
                    <Button size="sm" variant="primary" onClick={onBackToStore}>
                      去专家商店看看
                    </Button>
                  ) : mineFilter === "official" ? (
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() => onMineFilterChange("all")}
                    >
                      查看全部专家
                    </Button>
                  ) : (
                    <div className="flex flex-wrap items-center justify-center gap-2">
                      <Button size="sm" variant="primary" onClick={onBackToStore}>
                        去专家商店看看
                      </Button>
                      <Button size="sm" variant="secondary" onClick={onOpenManualCreate}>
                        手动新建私用专家
                      </Button>
                    </div>
                  )
                }
              />
            </div>
          ) : (
            <section
              aria-label="我的专家列表"
              data-testid="my-experts-grid"
              className="grid grid-cols-1 gap-3 md:grid-cols-2 md:gap-3.5"
            >
              {items.map((item) => {
                const isActive = item.slug === currentAgentId;
                const canQuickChat = isQuickChatReady(item);
                const isSummoningThis =
                  summoning && summoningTargetKey === `expert:${item.slug}`;
                const quickChatLabel = isActive ? "继续对话" : "对话";
                const identityBadge = resolveIdentityBadge(item);
                const needsAuth = item.needsAuthorization.length > 0 || !item.ready;

                return (
                  <article
                    key={item.slug}
                    data-testid={`expert-card-${item.slug}`}
                    data-my-expert-card={item.slug}
                    data-interactive="true"
                    onClick={() => onOpenDetail(item.slug)}
                    onKeyDown={(e) => {
                      if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) {
                        e.preventDefault();
                        onOpenDetail(item.slug);
                      }
                    }}
                    className="oc-skill-store-card flex cursor-pointer items-center gap-3.5 px-4 py-3.5"
                  >
                    <ExpertAvatar
                      slug={item.slug}
                      name={item.name}
                      avatarUrl={item.avatarUrl}
                      fallbackEmoji={item.avatarEmoji}
                      size={46}
                      shape="circle"
                    />

                    <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            onOpenDetail(item.slug);
                          }}
                          className="truncate text-left text-title font-semibold leading-snug tracking-tight text-fg outline-none focus-visible:underline"
                        >
                          {item.name}
                        </button>
                        <span
                          data-testid={`expert-identity-badge-${item.slug}`}
                          className={cn(
                            "inline-flex shrink-0 items-center rounded-md px-1.5 py-0.5 text-micro font-medium",
                            identityBadge.className,
                          )}
                        >
                          {identityBadge.label}
                        </span>
                        {isActive && (
                          <span className="inline-flex shrink-0 items-center rounded-full bg-accent-soft px-1.5 py-0.5 text-micro font-medium text-accent">
                            当前
                          </span>
                        )}
                        {item.hasUpdate && (
                          <span className="inline-flex shrink-0 items-center gap-0.5 rounded-full bg-accent-soft px-1.5 py-0.5 text-micro font-medium text-accent">
                            <ArrowUpCircle size={10} strokeWidth={2} aria-hidden="true" />
                            <span>可更新</span>
                          </span>
                        )}
                        {needsAuth && (
                          <span className="inline-flex shrink-0 items-center rounded-full bg-warning-soft px-1.5 py-0.5 text-micro font-medium text-warning">
                            待授权
                          </span>
                        )}
                      </div>

                      <p className="line-clamp-2 text-meta leading-relaxed text-muted">
                        {item.tagline || item.description}
                      </p>
                    </div>

                    <div className="flex shrink-0 items-center gap-1.5 pl-1">
                      {item.hasUpdate && (
                        <Button
                          size="sm"
                          variant="primary"
                          disabled={updating}
                          data-testid={`my-expert-update-${item.slug}`}
                          aria-label={`更新 ${item.name}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            onUpdateExpert(item);
                          }}
                          className="h-7 gap-1 rounded-full px-2.5 text-caption"
                        >
                          {updating ? (
                            <Spinner size={12} />
                          ) : (
                            <ArrowUpCircle size={12} aria-hidden="true" />
                          )}
                          <span>更新</span>
                        </Button>
                      )}

                      {canQuickChat ? (
                        <button
                          type="button"
                          disabled={summoning}
                          data-active={isActive ? "true" : undefined}
                          data-loading={isSummoningThis ? "true" : undefined}
                          data-testid={`expert-quick-chat-${item.slug}`}
                          aria-label={`${quickChatLabel}：${item.name}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            onQuickChat(item.slug);
                          }}
                          className={cn(quickChatBtnClassName, "ml-0")}
                        >
                          {isSummoningThis ? (
                            <Spinner size={12} />
                          ) : (
                            <MessageSquare size={12} strokeWidth={2} aria-hidden="true" />
                          )}
                          <span>{isSummoningThis ? "召唤中…" : quickChatLabel}</span>
                        </button>
                      ) : (
                        <button
                          type="button"
                          aria-label={`查看 ${item.name} 详情`}
                          onClick={(e) => {
                            e.stopPropagation();
                            onOpenDetail(item.slug);
                          }}
                          className="oc-skill-quick-btn focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        >
                          <ChevronRight size={16} strokeWidth={1.9} aria-hidden="true" />
                        </button>
                      )}
                    </div>
                  </article>
                );
              })}
            </section>
          )}
        </>
      )}
    </div>
  );
}
