import "../../styles/expert-store.css";
import {
  ChevronDown,
  CircleHelp,
  LogIn,
  MessageSquarePlus,
  Search,
  Sparkles,
  Upload,
  Users,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { type Agent, MAIN_AGENT, agentFromApiRow } from "../../lib/agents";
import { api } from "../../lib/api";
import { CHAT_CREATE_TEMPLATES } from "../../lib/chatCreateTemplates";
import {
  EXPERT_CATALOG,
  EXPERT_CATEGORIES,
  EXPERT_SCENARIOS,
  EXPERT_TEAMS,
  type ExpertCategoryId,
  type ExpertTeamPreset,
  normalizeExpertCategory,
  resolveExpertMeta,
  resolveExpertTeam,
} from "../../lib/expertCatalog";
import { PRODUCT_CAPABILITIES, type ProductFeatureId } from "../../lib/productCapabilities";
import type {
  AuthSession,
  MarketplaceCard,
  MarketplaceMyAgent,
} from "../../lib/types";
import { cn } from "../../lib/utils";
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  EmptyState,
  IconButton,
  Tooltip,
  WorkspacePageShell,
} from "../ui";
import { ExpertAvatar } from "../ui/ExpertAvatar";
import { ExpertDetailView, type ExpertStoreItem } from "./ExpertDetailView";

export interface SummonExpertPayload {
  agent: Agent;
  prompt?: string;
  teamPreset?: ExpertTeamPreset | null;
}

export interface ExpertsWorkspaceViewProps {
  auth: AuthSession | null;
  currentAgent: Agent;
  knownAgents?: readonly Agent[];
  onSummonExpert: (payload: SummonExpertPayload) => void;
  onAgentsChanged?: () => void;
  onOpenPluginAuth?: (pluginSlug: string) => void;
  onOpenPublish?: (kind: "agent") => void;
  onAskInChat?: (text: string) => void;
  onOpenMobileNav?: () => void;
  sidebarCollapsed?: boolean;
  onExpandSidebar?: () => void;
  sessionUnreadCount?: number;
  onOpenHelp?: (featureId: ProductFeatureId) => void;
  onRequireLogin?: () => void;
}

type StoreMode = "experts" | "teams";
type CategoryFilter = "all" | ExpertCategoryId;
type SelectedTarget =
  | { kind: "expert"; slug: string }
  | { kind: "team"; id: string }
  | null;

interface PendingAuthSummon {
  plugins: readonly string[];
  agent: Agent;
  ready: boolean;
  prompt?: string;
  teamPreset?: ExpertTeamPreset | null;
}

interface LocalInstallState {
  ready: boolean;
  needsAuthorization: readonly string[];
}

const BUILTIN_SLUGS = new Set(EXPERT_CATALOG.map((item) => item.slug));

function errorMessageOf(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message.trim()) return err.message.trim();
  return fallback;
}

function buildExpertStoreItems(
  myAgents: readonly MarketplaceMyAgent[],
  marketCards: readonly MarketplaceCard[],
  knownAgents: readonly Agent[],
  locallyInstalled: ReadonlyMap<string, LocalInstallState>,
): ExpertStoreItem[] {
  const myBySlug = new Map<string, MarketplaceMyAgent>();
  for (const row of myAgents) {
    const key = (row.slug || row.id || "").trim();
    if (key) myBySlug.set(key, row);
  }

  const knownBySlug = new Map<string, Agent>();
  for (const agent of knownAgents) {
    const key = agent.id.trim();
    if (key) knownBySlug.set(key, agent);
  }

  const marketBySlug = new Map<string, MarketplaceCard>();
  for (const card of marketCards) {
    if (card.kind !== "agent") continue;
    const key = card.slug.trim();
    if (key) marketBySlug.set(key, card);
  }

  const orderedSlugs: string[] = [];
  const seen = new Set<string>();
  const pushSlug = (slug: string) => {
    const normalized = slug.trim();
    if (!normalized || seen.has(normalized)) return;
    seen.add(normalized);
    orderedSlugs.push(normalized);
  };

  for (const preset of EXPERT_CATALOG) pushSlug(preset.slug);
  for (const row of myAgents) pushSlug(row.slug || row.id);
  for (const agent of knownAgents) pushSlug(agent.id);
  for (const card of marketCards) {
    if (card.kind === "agent") pushSlug(card.slug);
  }

  return orderedSlugs.map((slug) => {
    const myRow = myBySlug.get(slug);
    const knownRow = knownBySlug.get(slug);
    const marketRow = marketBySlug.get(slug);
    const isBuiltin = BUILTIN_SLUGS.has(slug);

    const rawTags = marketRow?.tags?.filter((t) => Boolean(t.trim())) ?? [];
    const rawUseCases = marketRow?.useCases?.filter((u) => Boolean(u.trim())) ?? [];
    const fallbackCapabilities =
      rawTags.length > 0 ? rawTags.slice(0, 4) : rawUseCases.slice(0, 3);

    const meta = resolveExpertMeta(slug, {
      displayName: myRow?.name || knownRow?.name || marketRow?.name,
      description: myRow?.description || knownRow?.description || marketRow?.description,
      category: marketRow?.category
        ? normalizeExpertCategory(marketRow.category)
        : knownRow?.category
          ? normalizeExpertCategory(knownRow.category)
          : undefined,
      capabilities: fallbackCapabilities.length > 0 ? fallbackCapabilities : undefined,
      samplePrompts: knownRow?.starters?.length ? knownRow.starters : undefined,
    });

    const localInstall = locallyInstalled.get(slug);
    const isDefault = slug === "main" || Boolean(myRow?.isDefault || knownRow?.isDefault);
    const preset = Boolean(
      myRow?.preset || knownRow?.preset || marketRow?.preset || (isBuiltin && !marketRow),
    );
    const installed = Boolean(
      isDefault ||
        preset ||
        myRow?.installed ||
        knownRow?.installed ||
        Boolean(localInstall) ||
        (isBuiltin && !marketRow),
    );
    const ready =
      myRow?.capabilityReadiness?.ready ??
      knownRow?.ready ??
      localInstall?.ready ??
      true;
    const needsAuthorization =
      myRow?.capabilityReadiness?.needsAuthorization ??
      knownRow?.needsAuthorization ??
      localInstall?.needsAuthorization ??
      [];

    const displayName = isBuiltin
      ? meta.displayName
      : (myRow?.name || knownRow?.name || marketRow?.name || meta.displayName);
    const description = isBuiltin
      ? meta.description
      : (myRow?.description || knownRow?.description || marketRow?.description || meta.description);

    const baseAgent: Agent = isDefault
      ? MAIN_AGENT
      : knownRow
        ? {
            ...knownRow,
            name: displayName,
            description,
            installed,
            preset,
            ready,
            needsAuthorization: [...needsAuthorization],
            starters: knownRow.starters?.length ? knownRow.starters : [...meta.samplePrompts],
          }
        : {
            ...agentFromApiRow({
              id: slug,
              name: displayName,
              description,
              avatarEmoji: myRow?.avatarEmoji ?? null,
              installed,
              isDefault,
              preset,
              capabilityReadiness: {
                ready,
                needsAuthorization: [...needsAuthorization],
              },
            }),
            tagline: meta.tagline,
            category: meta.category,
            starters: [...meta.samplePrompts],
          };

    return {
      slug,
      name: displayName,
      nickname: meta.nickname,
      avatarUrl: meta.avatarUrl,
      avatarEmoji: myRow?.avatarEmoji ?? knownRow?.avatarEmoji ?? null,
      category: marketRow?.category
        ? normalizeExpertCategory(marketRow.category)
        : meta.category,
      tagline: meta.tagline,
      description,
      capabilities: meta.capabilities,
      samplePrompts: meta.samplePrompts,
      installed,
      preset,
      isDefault,
      ready,
      needsAuthorization,
      fromMarketplace: Boolean(marketRow),
      installCount: marketRow?.installCount,
      users30d: marketRow?.users30d,
      agent: baseAgent,
    };
  });
}

function matchesQuery(query: string, fields: readonly (string | undefined)[]): boolean {
  if (!query) return true;
  const q = query.toLowerCase();
  return fields.some((field) => Boolean(field?.toLowerCase().includes(q)));
}

export function ExpertsWorkspaceView({
  auth,
  currentAgent,
  knownAgents = [],
  onSummonExpert,
  onAgentsChanged,
  onOpenPluginAuth,
  onOpenPublish,
  onAskInChat,
  onOpenMobileNav,
  sidebarCollapsed,
  onExpandSidebar,
  sessionUnreadCount,
  onOpenHelp,
  onRequireLogin,
}: ExpertsWorkspaceViewProps) {
  const [myAgents, setMyAgents] = useState<MarketplaceMyAgent[]>([]);
  const [marketCards, setMarketCards] = useState<MarketplaceCard[]>([]);
  const [loading, setLoading] = useState(false);
  const [locallyInstalled, setLocallyInstalled] = useState<Map<string, LocalInstallState>>(
    () => new Map(),
  );

  const [mode, setMode] = useState<StoreMode>("experts");
  const [selectedCategory, setSelectedCategory] = useState<CategoryFilter>("all");
  const [search, setSearch] = useState("");
  const [mineOnly, setMineOnly] = useState(false);

  const [selectedTarget, setSelectedTarget] = useState<SelectedTarget>(null);
  const [summoning, setSummoning] = useState(false);
  const [summonError, setSummonError] = useState<string | null>(null);
  const [pendingAuth, setPendingAuth] = useState<PendingAuthSummon | null>(null);

  useEffect(() => {
    if (!auth) {
      setMyAgents([]);
      setMarketCards([]);
      setLoading(false);
      return;
    }

    let cancelled = false;
    setLoading(true);
    Promise.all([
      api.listMyAgents(auth).catch(() => [] as MarketplaceMyAgent[]),
      api
        .searchMarketplace(auth, "", "agent", 50)
        .then((res) => res.results ?? [])
        .catch(() => [] as MarketplaceCard[]),
    ]).then(([mine, market]) => {
      if (cancelled) return;
      setMyAgents(mine);
      setMarketCards(market);
      setLoading(false);
    });

    return () => {
      cancelled = true;
    };
  }, [auth]);

  const allExperts = useMemo(
    () => buildExpertStoreItems(myAgents, marketCards, knownAgents, locallyInstalled),
    [myAgents, marketCards, knownAgents, locallyInstalled],
  );

  const expertsBySlug = useMemo(
    () => new Map(allExperts.map((item) => [item.slug, item])),
    [allExperts],
  );

  // Scope items for category counts (respects mode + mineOnly)
  const expertsInScope = useMemo(
    () => (mineOnly ? allExperts.filter((item) => item.installed) : allExperts),
    [allExperts, mineOnly],
  );

  const availableCategories = useMemo(() => {
    const counts = new Map<ExpertCategoryId, number>();
    if (mode === "experts") {
      for (const item of expertsInScope) {
        counts.set(item.category, (counts.get(item.category) ?? 0) + 1);
      }
    } else {
      for (const team of EXPERT_TEAMS) {
        counts.set(team.category, (counts.get(team.category) ?? 0) + 1);
      }
    }
    return EXPERT_CATEGORIES.filter((cat) => (counts.get(cat.id) ?? 0) > 0);
  }, [expertsInScope, mode]);

  // Reset category filter if it becomes empty after switching mode / mineOnly
  useEffect(() => {
    if (
      selectedCategory !== "all" &&
      !availableCategories.some((cat) => cat.id === selectedCategory)
    ) {
      setSelectedCategory("all");
    }
  }, [availableCategories, selectedCategory]);

  const trimmedQuery = search.trim();

  const filteredExperts = useMemo(() => {
    return expertsInScope.filter((item) => {
      if (selectedCategory !== "all" && item.category !== selectedCategory) return false;
      return matchesQuery(trimmedQuery, [
        item.name,
        item.nickname,
        item.slug,
        item.tagline,
        item.description,
        ...item.capabilities,
      ]);
    });
  }, [expertsInScope, selectedCategory, trimmedQuery]);

  const filteredTeams = useMemo(() => {
    return EXPERT_TEAMS.filter((team) => {
      if (selectedCategory !== "all" && team.category !== selectedCategory) return false;
      return matchesQuery(trimmedQuery, [
        team.name,
        team.nickname,
        team.id,
        team.description,
        ...team.capabilities,
      ]);
    });
  }, [selectedCategory, trimmedQuery]);

  const openExpertDetail = useCallback((slug: string) => {
    setSummonError(null);
    setPendingAuth(null);
    setSelectedTarget({ kind: "expert", slug });
  }, []);

  const openTeamDetail = useCallback((id: string) => {
    setSummonError(null);
    setPendingAuth(null);
    setSelectedTarget({ kind: "team", id });
  }, []);

  const handleOpenScenarioItem = useCallback(
    (itemRef: string) => {
      if (itemRef.startsWith("team:")) {
        const team = resolveExpertTeam(itemRef);
        if (team) openTeamDetail(team.id);
        return;
      }
      openExpertDetail(itemRef);
    },
    [openExpertDetail, openTeamDetail],
  );

  const ensureAgentInstalled = useCallback(
    async (
      item: ExpertStoreItem,
    ): Promise<{ agent: Agent; needsAuthorization: readonly string[] }> => {
      if (item.installed || !item.fromMarketplace || !auth) {
        return { agent: item.agent, needsAuthorization: [] };
      }

      const detail = await api.getMarketplaceDetail(auth, item.slug);
      const installRes = await api.installMarketplace(auth, detail.versionId);

      setLocallyInstalled((prev) => {
        const next = new Map(prev);
        next.set(item.slug, {
          ready: installRes.ready,
          needsAuthorization: installRes.needsAuthorization,
        });
        return next;
      });
      onAgentsChanged?.();

      const updatedAgent: Agent = {
        ...item.agent,
        installed: true,
        ready: installRes.ready,
        needsAuthorization: installRes.needsAuthorization,
      };
      return {
        agent: updatedAgent,
        needsAuthorization: installRes.needsAuthorization,
      };
    },
    [auth, onAgentsChanged],
  );

  const handleSummonSelected = useCallback(
    async (prompt?: string) => {
      if (!selectedTarget || summoning) return;
      setSummonError(null);
      setPendingAuth(null);

      if (selectedTarget.kind === "expert") {
        const item = expertsBySlug.get(selectedTarget.slug);
        if (!item) return;

        if (!item.installed && item.fromMarketplace && auth) {
          setSummoning(true);
          try {
            const { agent, needsAuthorization } = await ensureAgentInstalled(item);
            if (needsAuthorization.length > 0 || agent.ready === false) {
              setPendingAuth({
                plugins: needsAuthorization,
                agent,
                ready: agent.ready !== false,
                prompt,
                teamPreset: null,
              });
              return;
            }
            onSummonExpert({ agent, prompt, teamPreset: null });
          } catch (err) {
            setSummonError(errorMessageOf(err, "自动安装专家失败，请稍后重试"));
          } finally {
            setSummoning(false);
          }
          return;
        }

        if (item.installed && !item.ready) {
          return;
        }

        onSummonExpert({ agent: item.agent, prompt, teamPreset: null });
        return;
      }

      const team = resolveExpertTeam(selectedTarget.id);
      if (!team) return;
      const leadSlug = team.memberSlugs[0] ?? "main";
      const leadItem = expertsBySlug.get(leadSlug);

      if (leadItem && !leadItem.installed && leadItem.fromMarketplace && auth) {
        setSummoning(true);
        try {
          const { agent, needsAuthorization } = await ensureAgentInstalled(leadItem);
          if (needsAuthorization.length > 0 || agent.ready === false) {
            setPendingAuth({
              plugins: needsAuthorization,
              agent,
              ready: agent.ready !== false,
              prompt,
              teamPreset: team,
            });
            return;
          }
          onSummonExpert({ agent, prompt, teamPreset: team });
        } catch (err) {
          setSummonError(errorMessageOf(err, "准备专家团成员失败，请稍后重试"));
        } finally {
          setSummoning(false);
        }
        return;
      }

      if (leadItem?.installed && !leadItem.ready) {
        return;
      }

      onSummonExpert({
        agent: leadItem?.agent ?? currentAgent,
        prompt,
        teamPreset: team,
      });
    },
    [
      auth,
      currentAgent,
      ensureAgentInstalled,
      expertsBySlug,
      onSummonExpert,
      selectedTarget,
      summoning,
    ],
  );

  // Detail View
  if (selectedTarget && auth) {
    const detailExpert =
      selectedTarget.kind === "expert"
        ? (expertsBySlug.get(selectedTarget.slug) ?? null)
        : null;
    const detailTeam =
      selectedTarget.kind === "team"
        ? (resolveExpertTeam(selectedTarget.id) ?? null)
        : null;
    const teamMembers = detailTeam
      ? detailTeam.memberSlugs
          .map((slug) => expertsBySlug.get(slug))
          .filter((item): item is ExpertStoreItem => Boolean(item))
      : [];

    if (detailExpert || detailTeam) {
      return (
        <ExpertDetailView
          expert={detailExpert}
          team={detailTeam}
          teamMembers={teamMembers}
          isCurrent={Boolean(detailExpert && detailExpert.slug === currentAgent.id)}
          summoning={summoning}
          summonError={summonError}
          pendingAuthPlugins={pendingAuth?.plugins ?? []}
          pendingAuthReady={pendingAuth?.ready}
          onBack={() => {
            setSelectedTarget(null);
            setSummonError(null);
            setPendingAuth(null);
          }}
          onSummon={handleSummonSelected}
          onContinueSummon={
            pendingAuth?.ready
              ? () => {
                  onSummonExpert({
                    agent: pendingAuth.agent,
                    prompt: pendingAuth.prompt,
                    teamPreset: pendingAuth.teamPreset,
                  });
                }
              : undefined
          }
          onOpenPluginAuth={onOpenPluginAuth}
          onSelectMember={(member) => openExpertDetail(member.slug)}
          onOpenMobileNav={onOpenMobileNav}
          sidebarCollapsed={sidebarCollapsed}
          onExpandSidebar={onExpandSidebar}
          sessionUnreadCount={sessionUnreadCount}
        />
      );
    }
  }

  const showManageMenu = Boolean(auth && (onAskInChat || onOpenPublish));
  const showScenarioStrip = Boolean(auth && !trimmedQuery && !mineOnly);

  return (
    <WorkspacePageShell
      data-testid="experts-workspace"
      data-product-feature={PRODUCT_CAPABILITIES.agents.id}
      title="专家"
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
            <div className="relative hidden w-48 sm:block md:w-60">
              <Search
                size={14}
                strokeWidth={1.75}
                aria-hidden="true"
                className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-faint"
              />
              <input
                type="search"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="搜索专家或专家团"
                aria-label="搜索专家或专家团"
                className="h-8 w-full rounded-lg border border-border bg-surface pl-8 pr-7 text-body text-fg outline-none transition-colors placeholder:text-faint hover:border-border-strong focus:border-border-strong focus-visible:ring-2 focus-visible:ring-ring"
              />
              {search && (
                <button
                  type="button"
                  aria-label="清空搜索"
                  onClick={() => setSearch("")}
                  className="absolute right-1.5 top-1/2 flex size-5 -translate-y-1/2 items-center justify-center rounded text-faint hover:bg-hover hover:text-fg"
                >
                  <X size={12} aria-hidden="true" />
                </button>
              )}
            </div>
          )}

          {auth && (
            <Button
              variant="secondary"
              size="sm"
              aria-pressed={mineOnly}
              onClick={() => {
                setMineOnly((v) => !v);
                setMode("experts");
              }}
              className={cn(
                "shrink-0 px-2.5",
                mineOnly && "border-fg/35 bg-sidebar-active text-fg",
              )}
            >
              我的专家
            </Button>
          )}

          {showManageMenu && (
            <DropdownMenu modal={false}>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="primary"
                  size="sm"
                  data-testid="experts-manage-trigger"
                  className="shrink-0 gap-1"
                >
                  <span>管理 / 发布</span>
                  <ChevronDown size={13} strokeWidth={2} aria-hidden="true" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="min-w-[13rem]">
                {onAskInChat && (
                  <DropdownMenuItem
                    onSelect={() => onAskInChat(CHAT_CREATE_TEMPLATES.agent)}
                  >
                    <MessageSquarePlus size={14} aria-hidden="true" />
                    <span>对话引导创建</span>
                  </DropdownMenuItem>
                )}
                {onOpenPublish && (
                  <DropdownMenuItem onSelect={() => onOpenPublish("agent")}>
                    <Upload size={14} aria-hidden="true" />
                    <span>发布专家到社区</span>
                  </DropdownMenuItem>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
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
        <div className="relative sm:hidden">
          <Search
            size={15}
            strokeWidth={1.75}
            aria-hidden="true"
            className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-faint"
          />
          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="搜索专家或专家团"
            aria-label="移动端搜索专家或专家团"
            className="h-11 w-full rounded-xl border border-border bg-surface pl-9 pr-9 text-base text-fg outline-none transition-colors placeholder:text-faint focus:border-border-strong focus-visible:ring-2 focus-visible:ring-ring"
          />
          {search && (
            <button
              type="button"
              aria-label="清空移动端搜索"
              onClick={() => setSearch("")}
              className="absolute right-2 top-1/2 flex size-8 -translate-y-1/2 items-center justify-center rounded-lg text-faint hover:bg-hover hover:text-fg"
            >
              <X size={14} aria-hidden="true" />
            </button>
          )}
        </div>
      )}

      {!auth ? (
        <div className="mx-auto mt-6 w-full max-w-md rounded-2xl border border-border bg-surface p-2">
          <EmptyState
            icon={LogIn}
            title="登录后即可浏览并召唤专家"
            hint="探索各领域专家与多专家协作团，一键带入对话展开专业工作。"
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
        <>
          {/* Top Scenario Collections horizontal strip */}
          {showScenarioStrip && (
            <section aria-label="精选场景合集" data-testid="expert-scenarios-strip">
              <div className="expert-scenarios-track">
                {EXPERT_SCENARIOS.map((scene) => (
                  <article
                    key={scene.id}
                    data-testid={`expert-scenario-${scene.id}`}
                    className={cn("expert-scene-card", scene.themeClass)}
                  >
                    <img
                      src={scene.backdropUrl}
                      alt=""
                      aria-hidden="true"
                      loading="lazy"
                      decoding="async"
                      onError={(e) => {
                        e.currentTarget.style.display = "none";
                      }}
                      className="expert-scene-backdrop"
                    />
                    <div aria-hidden="true" className="expert-scene-scrim" />

                    <div className="relative z-[1]">
                      <h2 className="text-lg font-bold tracking-tight text-fg">
                        {scene.title}
                      </h2>
                      <p className="mt-0.5 text-caption text-muted">{scene.subtitle}</p>
                    </div>

                    <div className="relative z-[1] mt-3.5 flex flex-col gap-1.5">
                      {scene.itemSlugs.map((itemRef) => {
                        const isTeamRef = itemRef.startsWith("team:");
                        const team = isTeamRef ? resolveExpertTeam(itemRef) : undefined;
                        const expertItem = !isTeamRef ? expertsBySlug.get(itemRef) : undefined;
                        const label = team?.name ?? expertItem?.name ?? itemRef;
                        const avatarSlug = team?.id ?? expertItem?.slug ?? itemRef;
                        const avatarUrl = team?.avatarUrl ?? expertItem?.avatarUrl ?? "";

                        return (
                          <button
                            key={itemRef}
                            type="button"
                            data-testid={`scenario-item-${avatarSlug}`}
                            onClick={() => handleOpenScenarioItem(itemRef)}
                            className="expert-scene-row"
                          >
                            <ExpertAvatar
                              slug={avatarSlug}
                              name={label}
                              avatarUrl={avatarUrl}
                              size={34}
                              shape="circle"
                              className="ring-2 ring-surface"
                            />
                            <span className="truncate text-body font-medium text-fg">
                              {label}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  </article>
                ))}
              </div>
            </section>
          )}

          {/* Mid-section mode switch + dynamic category pills */}
          <section className="flex flex-col gap-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div
                role="tablist"
                aria-label="专家与专家团切换"
                className="expert-mode-tabs"
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={mode === "experts"}
                  data-testid="experts-tab-experts"
                  onClick={() => setMode("experts")}
                  className="expert-mode-tab"
                >
                  专家
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={mode === "teams"}
                  data-testid="experts-tab-teams"
                  onClick={() => {
                    setMode("teams");
                    setMineOnly(false);
                  }}
                  className="expert-mode-tab"
                >
                  专家团
                </button>
              </div>

              {loading && (
                <span className="text-caption text-faint">正在同步最新专家目录…</span>
              )}
            </div>

            {availableCategories.length > 0 && (
              <fieldset
                aria-label="专家分类筛选"
                className="expert-category-pills m-0 min-w-0 border-0 p-0"
              >
                <button
                  type="button"
                  aria-pressed={selectedCategory === "all"}
                  data-testid="expert-category-all"
                  onClick={() => setSelectedCategory("all")}
                  className="expert-category-pill"
                >
                  全部
                </button>
                {availableCategories.map((cat) => (
                  <button
                    key={cat.id}
                    type="button"
                    aria-pressed={selectedCategory === cat.id}
                    data-testid={`expert-category-${cat.id}`}
                    onClick={() => setSelectedCategory(cat.id)}
                    className="expert-category-pill"
                  >
                    {cat.label}
                  </button>
                ))}
              </fieldset>
            )}
          </section>

          {/* Cards Grid */}
          {mode === "experts" ? (
            filteredExperts.length > 0 ? (
              <section
                aria-label="专家列表"
                data-testid="experts-grid"
                className="grid grid-cols-2 gap-3 sm:gap-3.5 md:grid-cols-3 xl:grid-cols-4"
              >
                {filteredExperts.map((item) => {
                  const isActive = item.slug === currentAgent.id;
                  return (
                    <button
                      key={item.slug}
                      type="button"
                      data-testid={`expert-card-${item.slug}`}
                      data-expert-card="true"
                      onClick={() => openExpertDetail(item.slug)}
                      className="expert-store-card"
                    >
                      <div className="flex flex-col gap-3">
                        <div className="flex items-start gap-3">
                          <ExpertAvatar
                            slug={item.slug}
                            name={item.name}
                            avatarUrl={item.avatarUrl}
                            fallbackEmoji={item.avatarEmoji}
                            size={48}
                            shape="circle"
                          />
                          <div className="min-w-0 flex-1 pt-0.5">
                            <div className="flex items-center gap-1.5">
                              <span className="line-clamp-2 text-section font-semibold leading-snug text-fg">
                                {item.name}
                              </span>
                            </div>
                            <div className="mt-0.5 flex items-center gap-1.5">
                              <span className="truncate text-meta text-faint">
                                {item.nickname}
                              </span>
                              {isActive && (
                                <span className="shrink-0 rounded-full bg-accent-soft px-1.5 py-0.5 text-micro font-medium text-accent">
                                  当前
                                </span>
                              )}
                            </div>
                          </div>
                        </div>

                        <p className="line-clamp-2 text-meta leading-relaxed text-muted">
                          {item.tagline || item.description}
                        </p>
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                        {item.capabilities.slice(0, 2).map((cap) => (
                          <span key={cap} className="expert-cap-tag">
                            {cap}
                          </span>
                        ))}
                        {item.needsAuthorization.length > 0 && (
                          <span className="rounded-md bg-warning-soft px-2 py-0.5 text-caption font-medium text-warning">
                            待授权
                          </span>
                        )}
                      </div>
                    </button>
                  );
                })}
              </section>
            ) : (
              <div className="rounded-2xl border border-border bg-surface p-2">
                <EmptyState
                  icon={Sparkles}
                  title="未找到匹配的专家"
                  hint="可以换个关键词、清空分类筛选，或直接在对话中定制专属专家。"
                  action={
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => {
                        setSearch("");
                        setSelectedCategory("all");
                        setMineOnly(false);
                      }}
                    >
                      重置筛选
                    </Button>
                  }
                />
              </div>
            )
          ) : filteredTeams.length > 0 ? (
            <section
              aria-label="专家团列表"
              data-testid="expert-teams-grid"
              className="grid grid-cols-2 gap-3 sm:gap-3.5 md:grid-cols-3 xl:grid-cols-4"
            >
              {filteredTeams.map((team) => (
                <button
                  key={team.id}
                  type="button"
                  data-testid={`expert-team-card-${team.id}`}
                  data-expert-team-card="true"
                  onClick={() => openTeamDetail(team.id)}
                  className="expert-store-card"
                >
                  <div className="flex flex-col gap-3">
                    <div className="flex items-start gap-3">
                      <ExpertAvatar
                        slug={team.id}
                        name={team.name}
                        avatarUrl={team.avatarUrl}
                        size={48}
                        shape="circle"
                      />
                      <div className="min-w-0 flex-1 pt-0.5">
                        <span className="line-clamp-2 text-section font-semibold leading-snug text-fg">
                          {team.name}
                        </span>
                        <div className="mt-0.5 flex items-center gap-1.5">
                          <span className="truncate text-meta text-faint">
                            {team.nickname}
                          </span>
                        </div>
                      </div>
                    </div>

                    <p className="line-clamp-2 text-meta leading-relaxed text-muted">
                      {team.description}
                    </p>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      {team.capabilities.slice(0, 2).map((cap) => (
                        <span key={cap} className="expert-cap-tag">
                          {cap}
                        </span>
                      ))}
                    </div>
                    <div
                      className="flex shrink-0 items-center -space-x-1.5"
                      aria-label={`${team.memberSlugs.length} 位成员`}
                    >
                      {team.memberSlugs.map((memberSlug) => {
                        const meta = resolveExpertMeta(memberSlug);
                        return (
                          <ExpertAvatar
                            key={memberSlug}
                            slug={memberSlug}
                            name={meta.displayName}
                            avatarUrl={meta.avatarUrl}
                            size={20}
                            shape="circle"
                            className="ring-2 ring-surface"
                          />
                        );
                      })}
                    </div>
                  </div>
                </button>
              ))}
            </section>
          ) : (
            <div className="rounded-2xl border border-border bg-surface p-2">
              <EmptyState
                icon={Users}
                title="未找到匹配的专家团"
                hint="尝试清空搜索或切换全部分类查看全部协作方案。"
                action={
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => {
                      setSearch("");
                      setSelectedCategory("all");
                    }}
                  >
                    查看全部专家团
                  </Button>
                }
              />
            </div>
          )}
        </>
      )}
    </WorkspacePageShell>
  );
}
