import "../../styles/workspace-store.css";
import { ChevronLeft, CircleHelp, Sparkles, Users } from "lucide-react";
import { useCallback, useState } from "react";
import type { Agent } from "../../lib/agents";
import type { LocalAgentRecord } from "../../lib/expertLocalApi";
import { useDeveloperMode } from "../../lib/developerMode";
import { PRODUCT_CAPABILITIES, type ProductFeatureId } from "../../lib/productCapabilities";
import type { AuthSession, MarketplaceMyPublish } from "../../lib/types";
import { type PublishAgentPreset, useScopedPublishes } from "../publish";
import { Button, EmptyState, IconButton, Notice, Tooltip, WorkspacePageShell, useToast } from "../ui";
import { WorkspaceCatalogGrid } from "../ui/WorkspaceCatalogGrid";
import {
  WorkspaceFilterBar,
  WorkspaceMobileSearchToggle,
  WorkspaceSearchBox,
} from "../ui/WorkspaceFilterBar";
import { useWorkspaceSearchAndTabs } from "../ui/useWorkspaceSearchAndTabs";
import { ExpertDetailView, type ExpertStoreItem } from "./ExpertDetailView";
import {
  ExpertGuestPreview,
  ExpertScenariosStrip,
  ExpertStoreCard,
} from "./ExpertStoreCards";
import { ExpertTeamsGrid } from "./ExpertTeamsGrid";
import {
  type ExpertPrivateModalState,
  type ExpertPublishModalState,
  ExpertsAddMenu,
  ExpertsSharedModals,
  MyExpertsEntryCard,
} from "./ExpertsWorkspaceChrome";
import { type MyExpertsFilterId, MyExpertsView } from "./MyExpertsView";
import type { WorkspaceAiAssistMode } from "./WorkspaceAiAssistModal";
import {
  QUICK_CHAT_BTN_CLASS,
  isExpertQuickChatReady,
  isTeamQuickChatReady,
} from "./expertsWorkspaceCatalog";
import {
  type ExpertStoreFilterId,
  type ExpertStoreMode,
  type SummonExpertPayload,
  useExpertsWorkspaceData,
} from "./useExpertsWorkspaceData";

export type { SummonExpertPayload };

export interface ExpertsWorkspaceViewProps {
  auth: AuthSession | null;
  currentAgent: Agent;
  knownAgents?: readonly Agent[];
  onSummonExpert: (payload: SummonExpertPayload) => void;
  onAgentsChanged?: () => void;
  onOpenPluginAuth?: (pluginSlug: string) => void;
  onAskInChat?: (text: string) => void;
  onOpenMobileNav?: () => void;
  sidebarCollapsed?: boolean;
  onExpandSidebar?: () => void;
  sessionUnreadCount?: number;
  onOpenHelp?: (featureId: ProductFeatureId) => void;
  onRequireLogin?: () => void;
}

const SEARCH_DEBOUNCE_MS = 250;

const STORE_MODE_TABS = [
  { id: "experts" as const, label: "专家", testId: "experts-tab-experts" },
  { id: "teams" as const, label: "专家团", testId: "experts-tab-teams" },
];

export function ExpertsWorkspaceView({
  auth,
  currentAgent,
  knownAgents = [],
  onSummonExpert,
  onAgentsChanged,
  onOpenPluginAuth,
  onAskInChat,
  onOpenMobileNav,
  sidebarCollapsed,
  onExpandSidebar,
  sessionUnreadCount,
  onOpenHelp,
  onRequireLogin,
}: ExpertsWorkspaceViewProps) {
  const [developerMode] = useDeveloperMode();
  const toast = useToast();
  const publishes = useScopedPublishes(auth, "agent");

  const ws = useWorkspaceSearchAndTabs<ExpertStoreFilterId, MyExpertsFilterId, ExpertStoreMode>({
    initialMineFilter: "all",
    initialMode: "experts",
    debounceMs: SEARCH_DEBOUNCE_MS,
  });

  const data = useExpertsWorkspaceData({
    auth,
    currentAgent,
    knownAgents,
    ws,
    onSummonExpert,
    onAgentsChanged,
  });

  const [aiAssistMode, setAiAssistMode] = useState<WorkspaceAiAssistMode | null>(null);
  const [privateModal, setPrivateModal] = useState<ExpertPrivateModalState>({
    open: false,
    mode: "create",
    initialExpert: null,
  });
  const [publishModal, setPublishModal] = useState<ExpertPublishModalState>({
    open: false,
    initialAgent: null,
    revisionOf: null,
  });

  const openCreatePrivateModal = useCallback(() => {
    setPrivateModal({ open: true, mode: "create", initialExpert: null });
  }, []);

  const openEditPrivateModal = useCallback((expert: ExpertStoreItem) => {
    setPrivateModal({
      open: true,
      mode: "edit",
      initialExpert: {
        id: expert.slug,
        name: expert.name,
        description: expert.description,
        avatarEmoji: expert.avatarEmoji,
        model: expert.model,
      },
    });
  }, []);

  const handlePrivateSaved = useCallback(
    (record: LocalAgentRecord, savedMode: "create" | "edit") => {
      onAgentsChanged?.();
      void data.loadCatalog();
      const label = record.displayName?.trim() || record.id;
      toast(
        savedMode === "edit" ? `已保存私用专家「${label}」` : `已创建私用专家「${label}」`,
        "success",
      );
    },
    [data.loadCatalog, onAgentsChanged, toast],
  );

  const handlePrivateModalDeleted = useCallback(
    (agentId: string) => {
      onAgentsChanged?.();
      void data.loadCatalog();
      data.clearSelectedIfAgent(agentId);
      toast("已删除私用专家", "success");
    },
    [data.clearSelectedIfAgent, data.loadCatalog, onAgentsChanged, toast],
  );

  const openPublishModal = useCallback(
    (opts?: {
      initialAgent?: PublishAgentPreset | null;
      revisionOf?: MarketplaceMyPublish | null;
    }) => {
      setPublishModal({
        open: true,
        initialAgent: opts?.initialAgent ?? null,
        revisionOf: opts?.revisionOf ?? null,
      });
    },
    [],
  );

  const handlePublishPrivateExpert = useCallback(
    (expert: ExpertStoreItem) => {
      const localRow = data.privateAgents.find((row) => row.id === expert.slug);
      const name = localRow?.displayName?.trim() || expert.name;
      const preset: PublishAgentPreset = {
        sourceId: localRow?.id ?? expert.slug,
        slug: expert.slug,
        name,
        displayName: name,
        description: localRow?.description?.trim() || expert.description,
        avatarEmoji: localRow?.avatarEmoji ?? expert.avatarEmoji ?? undefined,
        greeting: localRow?.greeting,
        model: localRow?.model ?? expert.model ?? undefined,
      };
      openPublishModal({ initialAgent: preset, revisionOf: null });
    },
    [openPublishModal, data.privateAgents],
  );

  const handlePublished = useCallback(() => {
    void publishes.refresh();
    void data.loadCatalog();
    onAgentsChanged?.();
  }, [data.loadCatalog, onAgentsChanged, publishes.refresh]);

  const sharedModalsElement = (
    <ExpertsSharedModals
      auth={auth}
      aiAssistMode={aiAssistMode}
      privateModal={privateModal}
      publishModal={publishModal}
      privateAgents={data.privateAgents}
      publishes={publishes}
      onAskInChat={onAskInChat}
      onCloseAiAssist={() => setAiAssistMode(null)}
      onOpenCreatePrivate={openCreatePrivateModal}
      onOpenPublish={() => openPublishModal()}
      onClosePrivateModal={() => setPrivateModal((prev) => ({ ...prev, open: false }))}
      onPrivateSaved={handlePrivateSaved}
      onPrivateDeleted={handlePrivateModalDeleted}
      onPublishOpenChange={(open) =>
        setPublishModal((prev) =>
          open ? { ...prev, open: true } : { open: false, initialAgent: null, revisionOf: null },
        )
      }
      onPublished={handlePublished}
    />
  );

  // Detail View
  if (data.selectedTarget && auth) {
    const detailExpert =
      data.selectedTarget.kind === "expert"
        ? (data.expertsBySlug.get(data.selectedTarget.slug) ?? null)
        : null;
    const detailTeam =
      data.selectedTarget.kind === "team"
        ? (data.availableTeamsById.get(data.selectedTarget.id) ?? null)
        : null;
    const teamMembers = detailTeam
      ? detailTeam.memberSlugs
          .map((slug) => data.expertsBySlug.get(slug))
          .filter((item): item is ExpertStoreItem => Boolean(item))
      : [];

    if (detailExpert || detailTeam) {
      return (
        <>
          <ExpertDetailView
            auth={auth}
            expert={detailExpert}
            team={detailTeam}
            teamMembers={teamMembers}
            developerMode={developerMode}
            isCurrent={Boolean(detailExpert && detailExpert.slug === currentAgent.id)}
            summoning={data.summoning}
            updating={data.updating}
            uninstalling={data.uninstalling}
            summonError={data.summonError}
            actionError={data.actionError}
            pendingAuthPlugins={data.pendingAuth?.plugins ?? []}
            pendingAuthReady={data.pendingAuth?.ready}
            onBack={data.closeDetail}
            onSummon={data.handleSummonSelected}
            onContinueSummon={
              data.pendingAuth?.ready
                ? () => {
                    if (!data.pendingAuth) return;
                    onSummonExpert({
                      agent: data.pendingAuth.agent,
                      prompt: data.pendingAuth.prompt,
                      teamPreset: data.pendingAuth.teamPreset,
                    });
                  }
                : undefined
            }
            onOpenPluginAuth={onOpenPluginAuth}
            onSelectMember={(member) => data.openExpertDetail(member.slug)}
            onUpdate={(exp) => void data.handleUpdateExpert(exp)}
            onUninstall={(exp) => void data.handleUninstallExpert(exp)}
            onEditPrivate={openEditPrivateModal}
            onDeletePrivate={(exp) => void data.handleDeletePrivateExpert(exp)}
            onPublishToCommunity={handlePublishPrivateExpert}
            onOpenMobileNav={onOpenMobileNav}
            sidebarCollapsed={sidebarCollapsed}
            onExpandSidebar={onExpandSidebar}
            sessionUnreadCount={sessionUnreadCount}
          />
          {sharedModalsElement}
        </>
      );
    }
  }

  // Secondary View: 「我的专家」（完整保留 OCV5-1110 的 2 列 MyExpertsView 与商店对齐功能）
  if (auth && ws.subView === "mine") {
    return (
      <>
        <WorkspacePageShell
          data-testid="experts-workspace"
          data-product-feature={PRODUCT_CAPABILITIES.agents.id}
          onOpenMobileNav={onOpenMobileNav}
          sidebarCollapsed={sidebarCollapsed}
          onExpandSidebar={onExpandSidebar}
          sessionUnreadCount={sessionUnreadCount}
          maxWidth="wide"
          headerBorder="subtle"
          headerContentClassName="py-0 sm:py-0 min-h-12 sm:min-h-[52px]"
          contentClassName="gap-4"
          headerLeft={
            <div data-testid="my-experts-header" className="flex min-w-0 items-center gap-2.5">
              <button
                type="button"
                data-testid="my-experts-back"
                onClick={ws.backToHome}
                aria-label="返回专家商店"
                className="oc-skill-circle-btn size-8"
              >
                <ChevronLeft size={17} strokeWidth={2} aria-hidden="true" />
              </button>
              <h1 className="truncate text-title font-semibold tracking-tight text-fg">
                我的专家
              </h1>
              {!data.loading && (
                <span
                  data-testid="my-experts-header-count"
                  className="inline-flex items-center rounded-full bg-hover px-2 py-0.5 text-caption font-medium tabular-nums text-muted"
                >
                  {data.myExperts.length}
                </span>
              )}
            </div>
          }
          headerRight={
            <div className="flex items-center gap-2">
              <WorkspaceSearchBox
                value={ws.search}
                onChange={ws.setSearch}
                placeholder="搜索我的专家"
                ariaLabel="搜索我的专家"
              />
              <div className="oc-skill-pill-bar">
                <ExpertsAddMenu
                  menuMode="mine"
                  hasAskInChat={Boolean(onAskInChat)}
                  pendingPublishCount={publishes.pendingCount}
                  onAiAssist={setAiAssistMode}
                  onOpenCreatePrivate={openCreatePrivateModal}
                  onOpenPublish={() => openPublishModal()}
                  onOpenMine={ws.openMine}
                />
                <WorkspaceMobileSearchToggle
                  open={ws.mobileSearchOpen}
                  onToggle={ws.toggleMobileSearch}
                />
              </div>
            </div>
          }
        >
          {ws.mobileSearchOpen && (
            <WorkspaceSearchBox
              variant="mobile"
              inputRef={ws.mobileSearchInputRef}
              value={ws.search}
              onChange={ws.setSearch}
              placeholder="搜索我的专家"
              ariaLabel="移动端搜索我的专家"
              clearAriaLabel="清空移动端搜索"
            />
          )}

          {data.loadError && (
            <Notice
              tone="attention"
              title="目录同步异常"
              data-testid="experts-load-error"
              actions={[{ label: "重试", onClick: () => void data.loadCatalog() }]}
            >
              {data.loadError}
            </Notice>
          )}

          <MyExpertsView
            items={data.visibleMyExperts}
            currentAgentId={currentAgent.id}
            searchQuery={ws.search}
            mineFilter={ws.mineFilter}
            onMineFilterChange={ws.setMineFilter}
            onClearSearch={ws.clearSearch}
            onBackToStore={ws.backToHome}
            onOpenDetail={data.openExpertDetail}
            onQuickChat={data.handleQuickChatExpert}
            onUpdateExpert={(exp) => void data.handleUpdateExpert(exp)}
            onOpenAiCreate={onAskInChat ? () => setAiAssistMode("create") : undefined}
            onOpenManualCreate={openCreatePrivateModal}
            isQuickChatReady={isExpertQuickChatReady}
            quickChatBtnClassName={QUICK_CHAT_BTN_CLASS}
            summoning={data.summoning}
            summoningTargetKey={data.summoningTargetKey}
            updating={data.updating}
            publishes={publishes}
            onPublishNew={() => openPublishModal()}
            onEditAndResubmit={(row) => openPublishModal({ revisionOf: row })}
          />
        </WorkspacePageShell>
        {sharedModalsElement}
      </>
    );
  }

  const trimmedQuery = ws.trimmedQuery;
  const showScenarioStrip = Boolean(auth && !trimmedQuery && data.visibleScenarios.length > 0);

  return (
    <>
      <WorkspacePageShell
        data-testid="experts-workspace"
        data-product-feature={PRODUCT_CAPABILITIES.agents.id}
        title="专家"
        headerBorder="subtle"
        onOpenMobileNav={onOpenMobileNav}
        sidebarCollapsed={sidebarCollapsed}
        onExpandSidebar={onExpandSidebar}
        sessionUnreadCount={sessionUnreadCount}
        maxWidth="wide"
        headerContentClassName="py-0 sm:py-0 min-h-12 sm:min-h-[52px]"
        contentClassName="gap-5"
        headerRight={
          <>
            {auth && (
              <WorkspaceSearchBox
                value={ws.search}
                onChange={ws.setSearch}
                placeholder="搜索专家或专家团"
                ariaLabel="搜索专家或专家团"
              />
            )}

            {auth && (
              <ExpertsAddMenu
                menuMode="home"
                hasAskInChat={Boolean(onAskInChat)}
                pendingPublishCount={publishes.pendingCount}
                onAiAssist={setAiAssistMode}
                onOpenCreatePrivate={openCreatePrivateModal}
                onOpenPublish={() => openPublishModal()}
                onOpenMine={ws.openMine}
              />
            )}

            {onOpenHelp && (
              <Tooltip content="怎么用" side="bottom">
                <IconButton
                  size="sm"
                  shape="square"
                  aria-label="怎么用"
                  onClick={() => onOpenHelp(PRODUCT_CAPABILITIES.agents.id)}
                  className="size-8 shrink-0 rounded-lg text-muted hover:bg-hover hover:text-fg"
                >
                  <CircleHelp size={16} strokeWidth={1.65} aria-hidden="true" />
                </IconButton>
              </Tooltip>
            )}
          </>
        }
      >
        {/* Mobile full-width search bar (<640px, text-base prevents iOS Safari zoom) */}
        {auth && (
          <WorkspaceSearchBox
            variant="mobile"
            value={ws.search}
            onChange={ws.setSearch}
            placeholder="搜索专家或专家团"
            ariaLabel="移动端搜索专家或专家团"
            clearAriaLabel="清空移动端搜索"
          />
        )}

        {!auth ? (
          <ExpertGuestPreview onRequireLogin={onRequireLogin} />
        ) : (
          <>
            {data.loadError && (
              <Notice
                tone="attention"
                title="目录同步异常"
                data-testid="experts-load-error"
                actions={[{ label: "重试", onClick: () => void data.loadCatalog() }]}
              >
                {data.loadError}
              </Notice>
            )}

            {data.searchError && (
              <Notice
                tone="attention"
                title="搜索同步异常"
                data-testid="experts-search-error"
                actions={[{ label: "重试", onClick: data.retrySearch }]}
              >
                {data.searchError}
              </Notice>
            )}

            {/* Top Independent Entry Card: 「我的专家」（与「我的技能 / 我的插件」1:1 对称） */}
            {!trimmedQuery && (
              <MyExpertsEntryCard
                loading={data.loading}
                myExperts={data.myExperts}
                mineNeedsAuthCount={data.mineNeedsAuthCount}
                mineUpdateCount={data.mineUpdateCount}
                publishes={publishes}
                onOpenMine={() => ws.openMine("all")}
              />
            )}

            {/* Top Scenario Collections horizontal strip */}
            {showScenarioStrip && (
              <ExpertScenariosStrip
                scenarios={data.visibleScenarios}
                availableTeamsById={data.availableTeamsById}
                expertsBySlug={data.expertsBySlug}
                onOpenScenarioItem={data.handleOpenScenarioItem}
              />
            )}

            {/* Mid-section mode switch + dynamic category pills */}
            <section>
              <WorkspaceFilterBar
                headerClassName="gap-3"
                modeTabs={{
                  ariaLabel: "专家视图切换",
                  items: STORE_MODE_TABS,
                  value: ws.mode,
                  onChange: ws.setMode,
                }}
                trailing={
                  data.loading || data.searchingBackend ? (
                    <span className="text-caption text-faint">
                      {data.searchingBackend ? "正在查找社区专家…" : "正在加载专家列表…"}
                    </span>
                  ) : undefined
                }
                pills={
                  data.availableCategories.length > 0
                    ? {
                        ariaLabel: "专家分类筛选",
                        variant: "expert",
                        items: data.categoryPills,
                        value: data.effectiveCategory,
                        onChange: ws.setCategory,
                      }
                    : undefined
                }
              />
            </section>

            {/* Cards Grid */}
            {ws.mode === "experts" ? (
              <WorkspaceCatalogGrid
                items={data.filteredExperts}
                getKey={(item) => item.slug}
                as="section"
                ariaLabel="专家列表"
                gridTestId="experts-grid"
                columns="four"
                empty={{
                  icon: Sparkles,
                  wrapperClassName: "rounded-2xl border border-border bg-surface p-2",
                  title: "未找到匹配的专家",
                  hint: "可以换个关键词、清空分类筛选，或让 AI 帮你定制专属专家。",
                  action: (
                    <Button variant="secondary" size="sm" onClick={ws.resetFilters}>
                      重置筛选
                    </Button>
                  ),
                }}
                footer={
                  data.activeMarketHasMore ? (
                    <div className="flex justify-center pt-1">
                      <Button
                        variant="secondary"
                        size="sm"
                        loading={data.loadingMore}
                        data-testid="experts-load-more"
                        onClick={() => void data.handleLoadMore()}
                      >
                        {data.loadingMore ? "加载中…" : "加载更多社区专家"}
                      </Button>
                    </div>
                  ) : undefined
                }
                renderItem={(item) => (
                  <ExpertStoreCard
                    item={item}
                    currentAgentId={currentAgent.id}
                    summoning={data.summoning}
                    summoningTargetKey={data.summoningTargetKey}
                    onOpenDetail={data.openExpertDetail}
                    onQuickChat={data.handleQuickChatExpert}
                  />
                )}
              />
            ) : data.filteredTeams.length > 0 ? (
              <ExpertTeamsGrid
                teams={data.filteredTeams}
                expertsBySlug={data.expertsBySlug}
                summoning={data.summoning}
                summoningTargetKey={data.summoningTargetKey}
                canQuickChat={(team) => isTeamQuickChatReady(team, data.expertsBySlug)}
                onOpenTeamDetail={data.openTeamDetail}
                onQuickChatTeam={data.handleQuickChatTeam}
                quickChatBtnClassName={QUICK_CHAT_BTN_CLASS}
              />
            ) : (
              <div className="rounded-2xl border border-border bg-surface p-2">
                <EmptyState
                  icon={Users}
                  title="未找到匹配的专家团"
                  hint="尝试清空搜索或切换全部分类查看全部协作方案。"
                  action={
                    <Button variant="secondary" size="sm" onClick={ws.resetFilters}>
                      查看全部专家团
                    </Button>
                  }
                />
              </div>
            )}
          </>
        )}
      </WorkspacePageShell>
      {sharedModalsElement}
    </>
  );
}
