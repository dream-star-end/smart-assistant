import "../../styles/workspace-store.css";
import {
  AlertTriangle,
  ArrowUpCircle,
  Check,
  ChevronLeft,
  ChevronRight,
  CircleHelp,
  Layers,
  LogIn,
  MessageSquarePlus,
  Plus,
  SearchX,
  Sparkles,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CHAT_CREATE_TEMPLATES } from "../../lib/chatCreateTemplates";
import { useDeveloperMode } from "../../lib/developerMode";
import { PRODUCT_CAPABILITIES, type ProductFeatureId } from "../../lib/productCapabilities";
import type { AuthSession, MarketplaceMyPublish, SkillSummary } from "../../lib/types";
import { type PublishSkillPreset, useScopedPublishes } from "../publish";
import { Alert, Button, EmptyState, IconButton, Spinner, Tooltip, WorkspacePageShell } from "../ui";
import { WorkspaceCatalogGrid } from "../ui/WorkspaceCatalogGrid";
import {
  WorkspaceFilterBar,
  WorkspaceMobileSearchToggle,
  WorkspaceSearchBox,
} from "../ui/WorkspaceFilterBar";
import { useWorkspaceSearchAndTabs } from "../ui/useWorkspaceSearchAndTabs";
import { MySkillsView } from "./MySkillsView";
import { buildSkillExamplePrompts, SkillAppIcon } from "./SkillDetailModal";
import {
  MySkillsManageMenu,
  type SkillEditorTarget,
  SkillReadyGuidanceBanner,
  SkillsManageMenu,
  SkillsWorkspaceDialogs,
} from "./SkillsWorkspaceDialogs";
import type { WorkspaceAiAssistMode } from "./WorkspaceAiAssistModal";
import { skillDisplayTitle } from "../../lib/skillDisplay";
import type { MineSkillFilter, SkillStoreFilter, StoreSkillItem } from "./skillsWorkspaceCatalog";
import { type SkillReadyGuidance, useSkillsWorkspaceData } from "./useSkillsWorkspaceData";

export interface SkillsWorkspaceViewProps {
  auth: AuthSession | null;
  onAskInChat?: (text: string) => void;
  onOpenMobileNav?: () => void;
  sidebarCollapsed?: boolean;
  onExpandSidebar?: () => void;
  sessionUnreadCount?: number;
  onOpenHelp?: (featureId: ProductFeatureId) => void;
  onRequireLogin?: () => void;
}

/**
 * 独立消费级「技能」全屏工作区（1:1 复刻参考图 1 / 2 / 3）：
 * - 首页（图 1）：顶栏搜索/新建管理 + 顶部「我的技能」入口卡 + 横向精选卡行 + 「推荐」动态分类胶囊 + 一键静默直装卡片流；
 * - 二级「我的技能」（图 2）：`< 我的技能` + 右上「管理」胶囊 & 搜索 + 翡翠绿开关一键乐观启停；
 * - 技能详情（图 3）：64px 精美 App 图标 + 技能介绍 / 擅长领域 / 3 条可点击示例问句 + 吸底主按钮 + 克制高级编辑/评测/文件树入口。
 */
export function SkillsWorkspaceView({
  auth,
  onAskInChat,
  onOpenMobileNav,
  sidebarCollapsed,
  onExpandSidebar,
  sessionUnreadCount,
  onOpenHelp,
  onRequireLogin,
}: SkillsWorkspaceViewProps) {
  const [developerMode] = useDeveloperMode();
  const ws = useWorkspaceSearchAndTabs<SkillStoreFilter, MineSkillFilter>({
    initialMineFilter: "all",
    debounceMs: 0,
  });

  // 弹层与工作台状态
  const [selectedItemId, setSelectedItemId] = useState<string | null>(null);
  const [editorTarget, setEditorTarget] = useState<SkillEditorTarget | null>(null);
  const [aiAssistMode, setAiAssistMode] = useState<WorkspaceAiAssistMode | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [archiveOpen, setArchiveOpen] = useState(false);
  const [publishOpen, setPublishOpen] = useState(false);
  const [publishPreset, setPublishPreset] = useState<PublishSkillPreset | null>(null);
  const [publishRevision, setPublishRevision] = useState<MarketplaceMyPublish | null>(null);
  const [readyGuidance, setReadyGuidance] = useState<SkillReadyGuidance | null>(null);

  const publishes = useScopedPublishes(auth, "skill");

  const data = useSkillsWorkspaceData({
    auth,
    ws,
    onAskInChat,
    onSelectItemId: setSelectedItemId,
    onSetReadyGuidance: setReadyGuidance,
  });

  const openPublishNew = useCallback(() => {
    setPublishPreset(null);
    setPublishRevision(null);
    setPublishOpen(true);
  }, []);

  const openPublishFromSkill = useCallback((skill: SkillSummary) => {
    const display = skillDisplayTitle(skill);
    setSelectedItemId(null);
    setPublishRevision(null);
    setPublishPreset({
      sourceSkillName: skill.name,
      slug: skill.name,
      name: display.title || skill.name,
      description: skill.description ?? "",
    });
    setPublishOpen(true);
  }, []);

  const openPublishRevision = useCallback((row: MarketplaceMyPublish) => {
    setPublishPreset(null);
    setPublishRevision(row);
    setPublishOpen(true);
  }, []);

  const handlePublishOpenChange = useCallback((nextOpen: boolean) => {
    setPublishOpen(nextOpen);
    if (!nextOpen) {
      setPublishPreset(null);
      setPublishRevision(null);
    }
  }, []);

  const handleCreatedSkill = useCallback(
    (created?: { slug: string; description: string }) => {
      setCreateOpen(false);
      if (created) {
        const title =
          skillDisplayTitle({ name: created.slug, description: created.description }).title ||
          created.slug;
        setReadyGuidance({ slug: created.slug, displayName: title, kind: "created" });
        ws.setSubView("mine");
      }
      data.refreshData();
    },
    [data.refreshData, ws.setSubView],
  );

  const featuredStripRef = useRef<HTMLDivElement | null>(null);
  const [featuredScrollState, setFeaturedScrollState] = useState({
    canScrollLeft: false,
    canScrollRight: false,
  });

  const updateFeaturedScrollState = useCallback(() => {
    const el = featuredStripRef.current;
    if (!el) {
      setFeaturedScrollState((prev) =>
        prev.canScrollLeft || prev.canScrollRight
          ? { canScrollLeft: false, canScrollRight: false }
          : prev,
      );
      return;
    }
    const maxScrollLeft = el.scrollWidth - el.clientWidth;
    const canScrollLeft = el.scrollLeft > 2;
    const canScrollRight = maxScrollLeft > 2 && el.scrollLeft < maxScrollLeft - 2;
    setFeaturedScrollState((prev) =>
      prev.canScrollLeft === canScrollLeft && prev.canScrollRight === canScrollRight
        ? prev
        : { canScrollLeft, canScrollRight },
    );
  }, []);

  const scrollFeaturedStrip = useCallback((direction: "left" | "right") => {
    const el = featuredStripRef.current;
    if (!el) return;
    // 平滑横滚约一屏或两张卡宽度（桌面单卡 300px + 12px 间距 ≈ 624px）
    const step = Math.max(300, Math.min(624, Math.round(el.clientWidth * 0.8) || 624));
    const delta = direction === "left" ? -step : step;
    if (typeof el.scrollBy === "function") {
      el.scrollBy({ left: delta, behavior: "smooth" });
    } else {
      el.scrollLeft += delta;
    }
  }, []);

  useEffect(() => {
    if (ws.subView !== "home" || data.loading || data.featuredItems.length === 0) {
      setFeaturedScrollState((prev) =>
        prev.canScrollLeft || prev.canScrollRight
          ? { canScrollLeft: false, canScrollRight: false }
          : prev,
      );
      return;
    }
    updateFeaturedScrollState();
    const el = featuredStripRef.current;
    window.addEventListener("resize", updateFeaturedScrollState);
    let ro: ResizeObserver | null = null;
    if (el && typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(() => updateFeaturedScrollState());
      ro.observe(el);
    }
    return () => {
      window.removeEventListener("resize", updateFeaturedScrollState);
      ro?.disconnect();
    };
  }, [data.featuredItems.length, ws.subView, data.loading, updateFeaturedScrollState]);

  const selectedItem = useMemo(
    () => (selectedItemId ? (data.allItems.find((i) => !i.personalSkill && i.id === selectedItemId) ?? null) : null),
    [data.allItems, selectedItemId],
  );

  const normalizedQuery = ws.normalizedQuery;

  const resolveSkillCardExample = useCallback((item: StoreSkillItem): string => {
    const fromCard = item.marketplaceCard?.useCases?.[0]?.trim();
    if (fromCard) return fromCard;
    return (
      buildSkillExamplePrompts(
        {
          name: item.slug,
          description: item.summary,
          tags: item.tags,
          category: item.category,
          useCases: item.metaInput.useCases,
        },
        item.displayName,
        [],
      )[0]?.trim() ?? ""
    );
  }, []);

  const renderQuickActionBtn = (item: StoreSkillItem) => {
    const busy = data.busySlugs.has(item.id);
    const active = item.installed && item.enabled;
    const actionLabel = !item.installed
      ? `安装技能 ${item.displayName}`
      : !item.enabled
        ? `启用技能 ${item.displayName}`
        : `查看已启用技能 ${item.displayName}`;

    return (
      <button
        type="button"
        disabled={busy}
        data-active={active ? "true" : undefined}
        data-testid={`skill-quick-action-${item.slug}`}
        aria-label={actionLabel}
        title={active ? "已启用 · 点击查看详情" : "一键启用"}
        onClick={(e) => {
          e.stopPropagation();
          data.handleQuickAction(item);
        }}
        className="oc-skill-quick-btn focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-10 [@media(hover:none)]:min-w-10"
      >
        {busy ? (
          <Spinner size={15} />
        ) : active ? (
          <Check size={16} strokeWidth={2.3} aria-hidden="true" />
        ) : (
          <Plus size={17} strokeWidth={2} aria-hidden="true" />
        )}
      </button>
    );
  };

  const sharedDialogsEl = (
    <SkillsWorkspaceDialogs
      auth={auth}
      agents={data.agents}
      rates={data.rates}
      localSkills={data.localSkills}
      allItems={data.allItems}
      selectedItem={selectedItem}
      editorTarget={editorTarget}
      aiAssistMode={aiAssistMode}
      createOpen={createOpen}
      archiveOpen={archiveOpen}
      publishOpen={publishOpen}
      publishPreset={publishPreset}
      publishRevision={publishRevision}
      publishes={publishes}
      onAskInChat={onAskInChat}
      onCloseDetail={() => setSelectedItemId(null)}
      onCloseEditor={() => setEditorTarget(null)}
      onSetEditorTarget={setEditorTarget}
      onCloseAiAssist={() => setAiAssistMode(null)}
      onSetCreateOpen={setCreateOpen}
      onSetArchiveOpen={setArchiveOpen}
      onPublishOpenChange={handlePublishOpenChange}
      onOpenPublishNew={openPublishNew}
      onOpenPublishFromSkill={openPublishFromSkill}
      onCreatedSkill={handleCreatedSkill}
      onRefreshData={data.refreshData}
      onInstallSkill={data.installMarketplaceSkill}
      onUpgradeSkill={data.upgradeMarketplaceSkill}
      onUninstallSkill={data.uninstallMarketplaceSkill}
      onArchiveSkill={data.handleArchiveSkill}
      onDeleteSkill={data.handleDeleteSkill}
    />
  );

  // ── 视图 2：「我的技能」二级视图（1:1 对标参考图 2） ─────────────────────────
  if (auth && ws.subView === "mine") {
    return (
      <WorkspacePageShell
        data-testid="skills-workspace-view"
        data-product-feature={PRODUCT_CAPABILITIES.skills.id}
        onOpenMobileNav={onOpenMobileNav}
        sidebarCollapsed={sidebarCollapsed}
        onExpandSidebar={onExpandSidebar}
        sessionUnreadCount={sessionUnreadCount}
        maxWidth="wide"
        headerBorder="subtle"
        headerContentClassName="py-0 sm:py-0 min-h-12 sm:min-h-[52px]"
        headerLeft={
          <div className="flex min-w-0 items-center gap-2.5">
            <button
              type="button"
              onClick={ws.backToHome}
              aria-label="返回技能商店"
              className="oc-skill-circle-btn size-8"
            >
              <ChevronLeft size={17} strokeWidth={2} aria-hidden="true" />
            </button>
            <h1 className="truncate text-title font-semibold tracking-tight text-fg">我的技能</h1>
            <span className="inline-flex items-center rounded-full bg-hover px-2 py-0.5 text-caption font-medium tabular-nums text-muted">
              {data.myItems.length}
            </span>
          </div>
        }
        headerRight={
          <div className="flex items-center gap-2">
            <WorkspaceSearchBox
              value={ws.search}
              onChange={ws.setSearch}
              placeholder="搜索我的技能"
              ariaLabel="搜索我的技能"
            />
            <div className="oc-skill-pill-bar">
              <MySkillsManageMenu
                auth={auth}
                hasAskInChat={Boolean(onAskInChat)}
                onAiAssist={setAiAssistMode}
                onOpenPublishNew={openPublishNew}
                onOpenCreate={() => setCreateOpen(true)}
                onOpenArchive={() => setArchiveOpen(true)}
              />
              <WorkspaceMobileSearchToggle
                open={ws.mobileSearchOpen}
                onToggle={ws.toggleMobileSearch}
              />
            </div>
          </div>
        }
      >
        {data.confirmDialogEl}
        {data.personalChanges.confirmation}
        {data.personalIssue && (
          <Alert
            tone="warning"
            density="compact"
            action={<Button size="sm" disabled={data.personalChanges.busy} onClick={data.personalChanges.refresh}>刷新</Button>}
          >
            {data.personalIssue}
          </Alert>
        )}

        {ws.mobileSearchOpen && (
          <WorkspaceSearchBox
            variant="mobile"
            inputRef={ws.mobileSearchInputRef}
            value={ws.search}
            onChange={ws.setSearch}
            placeholder="搜索我的技能"
            ariaLabel="移动端搜索我的技能"
          />
        )}

        <SkillReadyGuidanceBanner
          guidance={readyGuidance}
          onDismiss={() => setReadyGuidance(null)}
          onTryInChat={onAskInChat ? data.trySkillInChat : undefined}
          onOpenDetail={setSelectedItemId}
        />

        <MySkillsView
          items={data.visibleMyItems}
          searchQuery={ws.search}
          mineFilter={ws.mineFilter}
          busySlugs={data.busySlugs}
          personalChanges={data.personalChanges}
          publishes={publishes}
          onMineFilterChange={ws.setMineFilter}
          onClearSearch={ws.clearSearch}
          onBackToStore={() => ws.setSubView("home")}
          onOpenCreate={() => setCreateOpen(true)}
          onSelectItem={setSelectedItemId}
          onToggleSkillEnabled={(item, checked) => void data.toggleSkillEnabled(item, checked)}
          onUpgradeSkill={(item) => void data.upgradeMarketplaceSkill(item)}
          onUninstallSkill={(item) => void data.uninstallMarketplaceSkill(item)}
          onPublishNew={openPublishNew}
          onEditAndResubmit={openPublishRevision}
        />

        {sharedDialogsEl}
      </WorkspacePageShell>
    );
  }

  // ── 视图 1：技能商店首页（1:1 对标参考图 1） ─────────────────────────────────
  return (
    <WorkspacePageShell
      data-testid="skills-workspace-view"
      data-product-feature={PRODUCT_CAPABILITIES.skills.id}
      title="技能"
      onOpenMobileNav={onOpenMobileNav}
      sidebarCollapsed={sidebarCollapsed}
      onExpandSidebar={onExpandSidebar}
      sessionUnreadCount={sessionUnreadCount}
      maxWidth="wide"
      headerBorder="subtle"
      headerContentClassName="py-0 sm:py-0 min-h-12 sm:min-h-[52px]"
      headerRight={
        <>
          {auth && (
            <WorkspaceSearchBox
              value={ws.search}
              onChange={ws.setSearch}
              placeholder="搜索技能"
              ariaLabel="搜索技能"
            />
          )}

          {auth && (
            <SkillsManageMenu
              trigger="home"
              hasAskInChat={Boolean(onAskInChat)}
              onAiAssist={setAiAssistMode}
              onOpenPublishNew={openPublishNew}
              onOpenCreate={() => setCreateOpen(true)}
              onOpenArchive={() => setArchiveOpen(true)}
            />
          )}

          {onOpenHelp && (
            <Tooltip content="怎么用" side="bottom">
              <IconButton
                size="sm"
                shape="square"
                aria-label="怎么用"
                onClick={() => onOpenHelp(PRODUCT_CAPABILITIES.skills.id)}
                className="size-8 shrink-0 rounded-lg text-muted hover:bg-hover hover:text-fg"
              >
                <CircleHelp size={16} strokeWidth={1.65} aria-hidden="true" />
              </IconButton>
            </Tooltip>
          )}
        </>
      }
    >
      {data.confirmDialogEl}

      {!auth ? (
        <div className="oc-skill-store-card mx-auto mt-6 w-full max-w-md p-2">
          <EmptyState
            icon={LogIn}
            title="登录后即可探索与管理技能"
            hint="一键启用高频技能、沉淀个人专属工作流或发布技能到社区都需要登录后访问。"
            action={
              onRequireLogin ? (
                <Button variant="primary" size="sm" onClick={onRequireLogin}>
                  去登录
                </Button>
              ) : undefined
            }
          />
        </div>
      ) : (
        <div className="flex flex-col gap-5 pb-6">
          {/* 移动端独立搜索框（防 iOS 自动缩放） */}
          <WorkspaceSearchBox
            variant="mobile"
            value={ws.search}
            onChange={ws.setSearch}
            placeholder="搜索技能"
            ariaLabel="移动端搜索技能"
            clearAriaLabel="清空移动端搜索"
          />

          {data.error && (
            <Alert
              tone="danger"
              density="compact"
              action={
                <Button size="sm" variant="secondary" onClick={data.refreshData}>
                  重试
                </Button>
              }
            >
              {data.error}
            </Alert>
          )}

          <SkillReadyGuidanceBanner
            guidance={readyGuidance}
            onDismiss={() => setReadyGuidance(null)}
            onTryInChat={onAskInChat ? data.trySkillInChat : undefined}
            onOpenDetail={setSelectedItemId}
          />

          {/* 顶部独立入口卡：我的技能 */}
          <button
            type="button"
            data-testid="my-skills-entry-card"
            data-interactive="true"
            onClick={() => ws.openMine("all")}
            className="oc-skill-store-card flex w-full items-center gap-3.5 px-4 py-3.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <span
              aria-hidden="true"
              data-testid="my-skills-entry-icon"
              data-icon="layers"
              className="oc-skill-mine-icon-box inline-flex size-11 shrink-0 items-center justify-center rounded-xl"
            >
              <Layers size={20} strokeWidth={1.85} />
            </span>
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="text-title font-semibold leading-snug tracking-tight text-fg">
                我的技能
              </span>
              <span className="truncate text-meta text-muted">
                使用过和我创建的技能
                {!publishes.loading && publishes.pendingCount > 0
                  ? ` · ${publishes.pendingCount} 个待审发布`
                  : !publishes.loading && publishes.publishedCount > 0
                    ? ` · ${publishes.publishedCount} 个社区发布`
                    : ""}
              </span>
            </span>
            <span className="flex shrink-0 items-center gap-1.5 text-muted">
              {!data.loading && data.mineWarningCount > 0 && (
                <span
                  data-testid="my-skills-warning-count"
                  className="oc-callout-danger inline-flex items-center gap-0.5 rounded-full px-2 py-0.5 text-caption font-medium tabular-nums text-danger"
                >
                  <AlertTriangle size={11} aria-hidden="true" />
                  <span>{data.mineWarningCount} 需关注</span>
                </span>
              )}
              {!data.loading && data.mineUpdateCount > 0 && (
                <span
                  data-testid="my-skills-update-count"
                  className="inline-flex items-center gap-0.5 rounded-full bg-accent-soft px-2 py-0.5 text-caption font-medium tabular-nums text-accent"
                >
                  <ArrowUpCircle size={11} aria-hidden="true" />
                  <span>{data.mineUpdateCount} 可更新</span>
                </span>
              )}
              {!data.loading && (
                <span
                  data-testid="my-skills-count"
                  className="inline-flex min-w-6 items-center justify-center rounded-full bg-hover px-2 py-0.5 text-caption font-medium tabular-nums text-muted"
                >
                  {data.myItems.length}
                </span>
              )}
              <ChevronRight
                size={17}
                strokeWidth={1.85}
                className="text-faint"
                aria-hidden="true"
              />
            </span>
          </button>

          {data.loading ? (
            <div className="space-y-5">
              <div className="flex gap-3 overflow-hidden">
                {[0, 1, 2].map((i) => (
                  <div
                    key={i}
                    className="h-[126px] w-[288px] shrink-0 animate-pulse rounded-2xl border border-border bg-surface/80"
                  />
                ))}
              </div>
              <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                {[0, 1, 2, 3].map((i) => (
                  <div
                    key={i}
                    className="h-[92px] animate-pulse rounded-2xl border border-border bg-surface/80"
                  />
                ))}
              </div>
            </div>
          ) : data.storeItems.length === 0 &&
            !normalizedQuery &&
            !data.searchingMarket &&
            !data.error ? (
            <div data-testid="skills-store-empty" className="oc-skill-store-card py-8">
              <EmptyState
                icon={Sparkles}
                title="暂无上架的公开技能"
                hint={
                  data.myItems.length > 0
                    ? "技能商店当前还没有公开上架的技能；你可以先前往「我的技能」管理本地技能，或创建新的专属技能。"
                    : "技能商店当前还没有公开上架的技能；你可以在对话里把常用工作流沉淀成专属技能，或立即从零新建一个。"
                }
                action={
                  <div className="flex flex-wrap items-center gap-2">
                    {data.myItems.length > 0 && (
                      <Button
                        variant="primary"
                        size="sm"
                        data-testid="skills-store-empty-open-mine"
                        onClick={() => ws.openMine("all")}
                      >
                        查看我的技能
                      </Button>
                    )}
                    {onAskInChat && (
                      <Button
                        variant={data.myItems.length > 0 ? "secondary" : "primary"}
                        size="sm"
                        onClick={() => onAskInChat(CHAT_CREATE_TEMPLATES.skill)}
                      >
                        <MessageSquarePlus size={14} aria-hidden="true" /> 对话引导创建
                      </Button>
                    )}
                    {(developerMode || !onAskInChat) && (
                      <Button variant="secondary" size="sm" onClick={() => setCreateOpen(true)}>
                        <Plus size={14} aria-hidden="true" /> 从零新建技能
                      </Button>
                    )}
                  </div>
                }
              />
            </div>
          ) : (
            <>
              {/* 横向精选卡行 */}
              {data.featuredItems.length > 0 && (
                <section aria-label="精选技能" className="relative">
                  <div
                    ref={featuredStripRef}
                    data-testid="skills-featured-strip"
                    onScroll={updateFeaturedScrollState}
                    className="oc-skill-featured-strip no-scrollbar"
                  >
                    {data.featuredItems.map((item) => (
                      <article
                        key={item.id}
                        data-featured-skill={item.slug}
                        data-interactive="true"
                        onClick={() => setSelectedItemId(item.id)}
                        onKeyDown={(e) => {
                          if (
                            e.target === e.currentTarget &&
                            (e.key === "Enter" || e.key === " ")
                          ) {
                            e.preventDefault();
                            setSelectedItemId(item.id);
                          }
                        }}
                        className="oc-skill-store-card oc-skill-featured-card cursor-pointer p-4"
                      >
                        <div className="flex items-center gap-3">
                          <SkillAppIcon skill={item.metaInput} size="md" />
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              setSelectedItemId(item.id);
                            }}
                            className="oc-mobile-target min-w-0 flex-1 truncate text-left text-title font-semibold leading-snug tracking-tight text-fg outline-none focus-visible:underline"
                          >
                            {item.displayName}
                          </button>
                          {renderQuickActionBtn(item)}
                        </div>
                        <p className="mt-3 line-clamp-2 text-meta leading-relaxed text-muted">
                          {item.summary}
                        </p>
                        {resolveSkillCardExample(item) && (
                          <p
                            data-testid={`skill-featured-example-${item.slug}`}
                            className="mt-2 truncate text-caption text-faint"
                          >
                            示例：「{resolveSkillCardExample(item)}」
                          </p>
                        )}
                      </article>
                    ))}
                  </div>

                  {featuredScrollState.canScrollLeft && (
                    <>
                      <div
                        aria-hidden="true"
                        data-testid="skills-featured-fade-left"
                        className="oc-skill-featured-fade oc-skill-featured-fade-left hidden sm:block"
                      />
                      <button
                        type="button"
                        data-testid="skills-featured-scroll-left"
                        aria-label="向左查看更多精选技能"
                        onClick={() => scrollFeaturedStrip("left")}
                        className="oc-skill-featured-nav-btn left-1.5 hidden focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:inline-flex"
                      >
                        <ChevronLeft size={16} strokeWidth={2.1} aria-hidden="true" />
                      </button>
                    </>
                  )}

                  {featuredScrollState.canScrollRight && (
                    <>
                      <div
                        aria-hidden="true"
                        data-testid="skills-featured-fade-right"
                        className="oc-skill-featured-fade oc-skill-featured-fade-right hidden sm:block"
                      />
                      <button
                        type="button"
                        data-testid="skills-featured-scroll-right"
                        aria-label="向右查看更多精选技能"
                        onClick={() => scrollFeaturedStrip("right")}
                        className="oc-skill-featured-nav-btn right-1.5 hidden focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:inline-flex"
                      >
                        <ChevronRight size={16} strokeWidth={2.1} aria-hidden="true" />
                      </button>
                    </>
                  )}
                </section>
              )}

              {/* 「推荐」区块（标题 + 分类胶囊 + 双列圆角卡列表） */}
              <section data-testid="skills-recommended-section" className="flex flex-col gap-3.5">
                <WorkspaceFilterBar
                  leading={<h2 className="text-lg font-semibold tracking-tight text-fg">推荐</h2>}
                  trailing={
                    normalizedQuery ? (
                      <span className="inline-flex items-center gap-1.5 text-caption tabular-nums text-faint">
                        {data.searchingMarket && <Spinner size={12} />}
                        {data.searchingMarket
                          ? "正在检索社区技能…"
                          : `匹配 ${data.recommendedItems.length} 个技能`}
                      </span>
                    ) : undefined
                  }
                  pills={{
                    ariaLabel: "技能分类筛选",
                    variant: "skill",
                    items: data.categoryPills,
                    value: data.effectiveCategory,
                    onChange: ws.setCategory,
                  }}
                />

                <WorkspaceCatalogGrid
                  items={data.recommendedItems}
                  getKey={(item) => item.id}
                  gridTestId="skills-recommended-list"
                  columns="two"
                  loading={data.recommendedItems.length === 0 && data.searchingMarket}
                  loadingTestId="skills-search-loading"
                  loadingText="正在检索社区技能…"
                  empty={{
                    icon: SearchX,
                    wrapperClassName: "oc-skill-store-card py-8",
                    title: "没有找到匹配的技能",
                    hint: normalizedQuery
                      ? `没有名称、简介或标签包含「${ws.trimmedQuery}」的技能。`
                      : "当前分类下暂时没有技能。",
                    action: (
                      <Button variant="secondary" size="sm" onClick={ws.resetFilters}>
                        重置筛选
                      </Button>
                    ),
                  }}
                  renderItem={(item) => (
                    <li
                      data-recommended-skill={item.slug}
                      data-interactive="true"
                      onClick={() => setSelectedItemId(item.id)}
                      onKeyDown={(e) => {
                        if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) {
                          e.preventDefault();
                          setSelectedItemId(item.id);
                        }
                      }}
                      className="oc-skill-store-card flex cursor-pointer items-center gap-3.5 px-4 py-3.5"
                    >
                      <SkillAppIcon skill={item.metaInput} size="md" />
                      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                        <div className="flex min-w-0 items-center gap-1.5">
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              setSelectedItemId(item.id);
                            }}
                            className="oc-mobile-target truncate text-left text-title font-semibold leading-snug tracking-tight text-fg outline-none focus-visible:underline"
                          >
                            {item.displayName}
                          </button>
                          {item.isCommunity && (
                            <span
                              data-testid={`skill-community-badge-${item.slug}`}
                              className="inline-flex shrink-0 items-center rounded-md bg-hover px-1.5 py-0.5 text-micro font-medium text-muted"
                            >
                              社区
                            </span>
                          )}
                        </div>
                        <p className="line-clamp-2 text-meta leading-relaxed text-muted">
                          {item.summary}
                        </p>
                        {resolveSkillCardExample(item) && (
                          <p
                            data-testid={`skill-card-example-${item.slug}`}
                            className="mt-0.5 truncate text-caption text-faint"
                          >
                            示例：「{resolveSkillCardExample(item)}」
                          </p>
                        )}
                      </div>
                      {renderQuickActionBtn(item)}
                    </li>
                  )}
                />
              </section>
            </>
          )}
        </div>
      )}

      {sharedDialogsEl}
    </WorkspacePageShell>
  );
}
