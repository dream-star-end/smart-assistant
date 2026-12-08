import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Agent } from "../../lib/agents";
import { api, apiErrorMessage } from "../../lib/api";
import { MARKETPLACE_PAGE_SIZE, fetchAllMarketplaceCatalog } from "../../lib/marketplace";
import {
  EXPERT_CATEGORIES,
  EXPERT_SCENARIOS,
  type ExpertCategoryId,
  type ExpertTeamPreset,
  resolveAvailableExpertTeams,
} from "../../lib/expertCatalog";
import { type LocalAgentRecord, expertLocalApi } from "../../lib/expertLocalApi";
import type {
  AuthSession,
  MarketplaceCard,
  MarketplaceInstalled,
  MarketplaceMyAgent,
} from "../../lib/types";
import { useToast } from "../ui";
import type { WorkspaceFilterPill } from "../ui/WorkspaceFilterBar";
import {
  type UseWorkspaceSearchAndTabsResult,
  useResetStaleCategory,
} from "../ui/useWorkspaceSearchAndTabs";
import type { ExpertStoreItem } from "./ExpertDetailView";
import type { MyExpertsFilterId } from "./MyExpertsView";
import {
  type LocalInstallState,
  buildExpertStoreItems,
  hasMoreFromSearchResponse,
  matchesQuery,
  mergeMarketCards,
} from "./expertsWorkspaceCatalog";

export type ExpertStoreMode = "experts" | "teams";

export type ExpertStoreFilterId = ExpertCategoryId | "community";

export type SelectedExpertTarget =
  | { kind: "expert"; slug: string }
  | { kind: "team"; id: string }
  | null;

export interface PendingAuthSummon {
  plugins: readonly string[];
  agent: Agent;
  ready: boolean;
  prompt?: string;
  teamPreset?: ExpertTeamPreset | null;
}

export interface SummonExpertPayload {
  agent: Agent;
  prompt?: string;
  teamPreset?: ExpertTeamPreset | null;
}

const MARKET_PAGE_SIZE = MARKETPLACE_PAGE_SIZE;

function errorMessageOf(err: unknown, fallback: string): string {
  return apiErrorMessage(err, fallback);
}

export interface UseExpertsWorkspaceDataParams {
  auth: AuthSession | null;
  currentAgent: Agent;
  knownAgents: readonly Agent[];
  ws: UseWorkspaceSearchAndTabsResult<ExpertStoreFilterId, MyExpertsFilterId, ExpertStoreMode>;
  onSummonExpert: (payload: SummonExpertPayload) => void;
  onAgentsChanged?: () => void;
}

export function useExpertsWorkspaceData({
  auth,
  currentAgent,
  knownAgents,
  ws,
  onSummonExpert,
  onAgentsChanged,
}: UseExpertsWorkspaceDataParams) {
  const toast = useToast();
  const [myAgents, setMyAgents] = useState<MarketplaceMyAgent[]>([]);
  const [myAgentsLoaded, setMyAgentsLoaded] = useState(false);
  const [privateAgents, setPrivateAgents] = useState<LocalAgentRecord[]>([]);
  const [installedRows, setInstalledRows] = useState<MarketplaceInstalled[]>([]);
  const [marketCards, setMarketCards] = useState<MarketplaceCard[]>([]);
  const [marketHasMore, setMarketHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [locallyInstalled, setLocallyInstalled] = useState<Map<string, LocalInstallState>>(
    () => new Map(),
  );

  const [searchMarketCards, setSearchMarketCards] = useState<MarketplaceCard[] | null>(null);
  const [searchHasMore, setSearchHasMore] = useState(false);
  const [searchingBackend, setSearchingBackend] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [searchRetryNonce, setSearchRetryNonce] = useState(0);

  const [selectedTarget, setSelectedTarget] = useState<SelectedExpertTarget>(null);
  const [summoning, setSummoning] = useState(false);
  const [updating, setUpdating] = useState(false);
  const [uninstalling, setUninstalling] = useState(false);
  const [summoningTargetKey, setSummoningTargetKey] = useState<string | null>(null);
  const [summonError, setSummonError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [pendingAuth, setPendingAuth] = useState<PendingAuthSummon | null>(null);

  const loadEpochRef = useRef(0);
  const searchEpochRef = useRef(0);

  const loadCatalog = useCallback(async () => {
    if (!auth) {
      setMyAgents([]);
      setMyAgentsLoaded(false);
      setPrivateAgents([]);
      setInstalledRows([]);
      setMarketCards([]);
      setMarketHasMore(false);
      setSearchMarketCards(null);
      setSearchHasMore(false);
      setSearchError(null);
      setLoadError(null);
      setLoading(false);
      return;
    }

    const epoch = ++loadEpochRef.current;
    setLoading(true);
    setLoadError(null);

    const [mineResult, localResult, installedResult, marketResult] = await Promise.allSettled([
      api.listMyAgents(auth),
      expertLocalApi.listLocalAgents(auth),
      api.listMarketplaceInstalled(auth),
      fetchAllMarketplaceCatalog(
        (offset, limit) => api.searchMarketplace(auth, "", "agent", limit, offset),
        { pageSize: MARKET_PAGE_SIZE },
      ),
    ]);

    if (loadEpochRef.current !== epoch) return;

    const mineOk = mineResult.status === "fulfilled";
    const marketOk = marketResult.status === "fulfilled";

    if (mineOk) {
      setMyAgents(mineResult.value);
      setMyAgentsLoaded(true);
    } else {
      setMyAgents([]);
      setMyAgentsLoaded(false);
    }
    setPrivateAgents(
      localResult.status === "fulfilled"
        ? localResult.value.filter((row) => row.source === "private")
        : [],
    );
    setInstalledRows(installedResult.status === "fulfilled" ? installedResult.value : []);
    if (marketOk) {
      const res = marketResult.value;
      setMarketCards(res.results ?? []);
      setMarketHasMore(Boolean(res.hasMore));
    } else {
      setMarketCards([]);
      setMarketHasMore(false);
    }

    if (!mineOk && !marketOk) {
      setLoadError("专家目录加载失败，请检查网络后重试。");
    } else if (!mineOk) {
      setLoadError("我的专家列表加载失败，部分已安装专家可能暂未显示，请重试。");
    } else if (!marketOk) {
      setLoadError("社区专家目录加载失败，当前仅显示本地已安装专家，请重试。");
    }
    setLoading(false);
  }, [auth]);

  useEffect(() => {
    void loadCatalog();
    return () => {
      loadEpochRef.current += 1;
    };
  }, [loadCatalog]);

  const trimmedQuery = ws.trimmedQuery;
  const debouncedQuery = auth && ws.subView === "home" ? ws.debouncedQuery : "";

  useEffect(() => {
    if (!auth || ws.subView !== "home" || !trimmedQuery) {
      setSearchMarketCards(null);
      setSearchHasMore(false);
      setSearchingBackend(false);
      setSearchError(null);
    }
  }, [auth, ws.subView, trimmedQuery]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: searchRetryNonce 仅作为搜索重试触发器
  useEffect(() => {
    if (!auth || ws.subView !== "home" || !debouncedQuery) return;
    const epoch = ++searchEpochRef.current;
    setSearchingBackend(true);
    setSearchError(null);
    void api
      .searchMarketplace(auth, debouncedQuery, "agent", MARKET_PAGE_SIZE)
      .then((res) => {
        if (searchEpochRef.current !== epoch) return;
        const typed = res as { results?: MarketplaceCard[]; hasMore?: boolean };
        setSearchMarketCards(typed.results ?? []);
        setSearchHasMore(hasMoreFromSearchResponse(typed, MARKET_PAGE_SIZE));
      })
      .catch((err) => {
        if (searchEpochRef.current !== epoch) return;
        setSearchError(errorMessageOf(err, "社区专家搜索失败，请重试。"));
      })
      .finally(() => {
        if (searchEpochRef.current === epoch) setSearchingBackend(false);
      });
    return () => {
      searchEpochRef.current += 1;
    };
  }, [auth, ws.subView, debouncedQuery, searchRetryNonce]);

  const activeMarketCards =
    debouncedQuery && searchMarketCards !== null ? searchMarketCards : marketCards;
  const activeMarketHasMore =
    debouncedQuery && searchMarketCards !== null ? searchHasMore : marketHasMore;

  const backendMatchedSlugs = useMemo(
    () =>
      debouncedQuery && searchMarketCards !== null
        ? new Set(searchMarketCards.map((c) => c.slug))
        : null,
    [debouncedQuery, searchMarketCards],
  );

  const handleLoadMore = useCallback(async () => {
    if (!auth || loadingMore || !activeMarketHasMore) return;
    const isSearching = Boolean(debouncedQuery && searchMarketCards !== null);
    const offset = isSearching ? (searchMarketCards?.length ?? 0) : marketCards.length;
    setLoadingMore(true);
    try {
      const page = await expertLocalApi.searchMarketplaceAgentsPage(auth, {
        q: isSearching ? debouncedQuery : "",
        limit: MARKET_PAGE_SIZE,
        offset,
      });
      const more = hasMoreFromSearchResponse(page, MARKET_PAGE_SIZE);
      if (isSearching) {
        setSearchMarketCards((prev) => mergeMarketCards(prev ?? [], page.results));
        setSearchHasMore(more);
      } else {
        setMarketCards((prev) => mergeMarketCards(prev, page.results));
        setMarketHasMore(more);
      }
    } catch (err) {
      toast(errorMessageOf(err, "加载更多社区专家失败，请重试"), "error");
    } finally {
      setLoadingMore(false);
    }
  }, [
    auth,
    loadingMore,
    activeMarketHasMore,
    debouncedQuery,
    searchMarketCards,
    marketCards.length,
    toast,
  ]);

  const allExperts = useMemo(
    () =>
      buildExpertStoreItems({
        myAgents,
        myAgentsLoaded,
        privateAgents,
        installedRows,
        marketCards: activeMarketCards,
        knownAgents,
        locallyInstalled,
      }),
    [
      myAgents,
      myAgentsLoaded,
      privateAgents,
      installedRows,
      activeMarketCards,
      knownAgents,
      locallyInstalled,
    ],
  );

  const expertsBySlug = useMemo(
    () => new Map(allExperts.map((item) => [item.slug, item])),
    [allExperts],
  );

  const availableExpertSlugs = useMemo(
    () => new Set(allExperts.map((item) => item.slug)),
    [allExperts],
  );

  const availableTeams = useMemo(
    () => resolveAvailableExpertTeams(availableExpertSlugs),
    [availableExpertSlugs],
  );

  const availableTeamsById = useMemo(
    () => new Map(availableTeams.map((team) => [team.id, team])),
    [availableTeams],
  );

  const visibleScenarios = useMemo(() => {
    return EXPERT_SCENARIOS.map((scene) => {
      const validRefs = scene.itemSlugs.filter((ref) => {
        if (ref.startsWith("team:")) {
          return availableTeamsById.has(ref.slice(5));
        }
        return expertsBySlug.has(ref);
      });
      return { ...scene, itemSlugs: validRefs };
    }).filter((scene) => scene.itemSlugs.length > 0);
  }, [availableTeamsById, expertsBySlug]);

  // Installed / private experts for 「我的专家」 secondary view
  const myExperts = useMemo(() => {
    const sourceRank = (item: ExpertStoreItem) =>
      item.isDefault ? 0 : item.source === "private" ? 1 : item.source === "marketplace" ? 2 : 3;
    return allExperts
      .filter((item) => item.installed)
      .sort((a, b) => {
        const rankDiff = sourceRank(a) - sourceRank(b);
        if (rankDiff !== 0) return rankDiff;
        const updateDiff = Number(b.hasUpdate) - Number(a.hasUpdate);
        if (updateDiff !== 0) return updateDiff;
        return 0;
      });
  }, [allExperts]);

  const mineUpdateCount = useMemo(
    () => myExperts.filter((item) => item.hasUpdate).length,
    [myExperts],
  );

  const mineNeedsAuthCount = useMemo(
    () => myExperts.filter((item) => item.needsAuthorization.length > 0 || !item.ready).length,
    [myExperts],
  );

  const visibleMyExperts = useMemo(() => {
    if (ws.mineFilter === "published") return [];
    return myExperts.filter((item) => {
      if (ws.mineFilter === "private" && item.source !== "private") return false;
      if (ws.mineFilter === "community" && item.source !== "marketplace") return false;
      if (ws.mineFilter === "official" && item.source !== "preset" && item.source !== "default") {
        return false;
      }
      return matchesQuery(trimmedQuery, [
        item.name,
        item.nickname,
        item.slug,
        item.tagline,
        item.description,
        ...item.capabilities,
      ]);
    });
  }, [myExperts, ws.mineFilter, trimmedQuery]);

  const hasCommunityExperts = useMemo(
    () => ws.mode === "experts" && allExperts.some((item) => item.source === "marketplace"),
    [ws.mode, allExperts],
  );

  // Scope items for category counts on home storefront
  const availableCategories = useMemo(() => {
    const counts = new Map<ExpertCategoryId, number>();
    if (ws.mode === "experts") {
      for (const item of allExperts) {
        counts.set(item.category, (counts.get(item.category) ?? 0) + 1);
      }
    } else {
      for (const team of availableTeams) {
        counts.set(team.category, (counts.get(team.category) ?? 0) + 1);
      }
    }
    return EXPERT_CATEGORIES.filter((cat) => (counts.get(cat.id) ?? 0) > 0);
  }, [allExperts, ws.mode, availableTeams]);

  const availableCategoryIds = useMemo<ExpertStoreFilterId[]>(
    () => [
      ...(hasCommunityExperts ? (["community"] as const) : []),
      ...availableCategories.map((cat) => cat.id),
    ],
    [hasCommunityExperts, availableCategories],
  );

  const effectiveCategory = useResetStaleCategory(
    ws.category,
    availableCategoryIds,
    ws.setCategory,
  );

  const categoryPills = useMemo<WorkspaceFilterPill<"all" | ExpertStoreFilterId>[]>(
    () => [
      { id: "all", label: "全部", testId: "expert-category-all" },
      ...(hasCommunityExperts
        ? [{ id: "community" as const, label: "社区发布", testId: "expert-category-community" }]
        : []),
      ...availableCategories.map((cat) => ({
        id: cat.id,
        label: cat.label,
        testId: `expert-category-${cat.id}`,
      })),
    ],
    [hasCommunityExperts, availableCategories],
  );

  const filteredExperts = useMemo(() => {
    return allExperts.filter((item) => {
      if (effectiveCategory === "community") {
        if (item.source !== "marketplace") return false;
      } else if (effectiveCategory !== "all" && item.category !== effectiveCategory) {
        return false;
      }
      if (backendMatchedSlugs?.has(item.slug)) return true;
      return matchesQuery(trimmedQuery, [
        item.name,
        item.nickname,
        item.slug,
        item.tagline,
        item.description,
        ...item.capabilities,
      ]);
    });
  }, [allExperts, effectiveCategory, trimmedQuery, backendMatchedSlugs]);

  const filteredTeams = useMemo(() => {
    return availableTeams.filter((team) => {
      if (effectiveCategory !== "all" && team.category !== effectiveCategory) return false;
      return matchesQuery(trimmedQuery, [
        team.name,
        team.nickname,
        team.id,
        team.description,
        ...team.capabilities,
      ]);
    });
  }, [availableTeams, effectiveCategory, trimmedQuery]);

  const openExpertDetail = useCallback((slug: string) => {
    setSummonError(null);
    setActionError(null);
    setPendingAuth(null);
    setSelectedTarget({ kind: "expert", slug });
  }, []);

  const openTeamDetail = useCallback((id: string) => {
    setSummonError(null);
    setActionError(null);
    setPendingAuth(null);
    setSelectedTarget({ kind: "team", id });
  }, []);

  const closeDetail = useCallback(() => {
    setSelectedTarget(null);
    setSummonError(null);
    setActionError(null);
    setPendingAuth(null);
  }, []);

  const handleOpenScenarioItem = useCallback(
    (itemRef: string) => {
      if (itemRef.startsWith("team:")) {
        const teamId = itemRef.slice(5).trim();
        if (availableTeamsById.has(teamId)) openTeamDetail(teamId);
        return;
      }
      if (expertsBySlug.has(itemRef)) {
        openExpertDetail(itemRef);
      }
    },
    [availableTeamsById, expertsBySlug, openExpertDetail, openTeamDetail],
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
      void loadCatalog();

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
    [auth, loadCatalog, onAgentsChanged],
  );

  const summonTarget = useCallback(
    async (
      target: NonNullable<SelectedExpertTarget>,
      prompt?: string,
      options?: { openDetailOnFallback?: boolean },
    ) => {
      if (summoning) return;
      const openDetailOnFallback = Boolean(options?.openDetailOnFallback);
      const targetKey = `${target.kind}:${target.kind === "expert" ? target.slug : target.id}`;
      setSummonError(null);
      setActionError(null);
      setPendingAuth(null);

      if (target.kind === "expert") {
        const item = expertsBySlug.get(target.slug);
        if (!item) return;

        if (!item.installed && item.fromMarketplace && auth) {
          setSummoning(true);
          setSummoningTargetKey(targetKey);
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
              if (openDetailOnFallback) setSelectedTarget(target);
              return;
            }
            onSummonExpert({ agent, prompt, teamPreset: null });
          } catch (err) {
            setSummonError(errorMessageOf(err, "自动安装专家失败，请稍后重试"));
            if (openDetailOnFallback) setSelectedTarget(target);
          } finally {
            setSummoning(false);
            setSummoningTargetKey(null);
          }
          return;
        }

        if (item.installed && !item.ready) {
          if (openDetailOnFallback) setSelectedTarget(target);
          return;
        }

        onSummonExpert({ agent: item.agent, prompt, teamPreset: null });
        return;
      }

      const team = availableTeamsById.get(target.id);
      if (!team) return;
      const leadSlug = team.memberSlugs[0] ?? "main";
      const leadItem = expertsBySlug.get(leadSlug);

      if (leadItem && !leadItem.installed && leadItem.fromMarketplace && auth) {
        setSummoning(true);
        setSummoningTargetKey(targetKey);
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
            if (openDetailOnFallback) setSelectedTarget(target);
            return;
          }
          onSummonExpert({ agent, prompt, teamPreset: team });
        } catch (err) {
          setSummonError(errorMessageOf(err, "准备专家团成员失败，请稍后重试"));
          if (openDetailOnFallback) setSelectedTarget(target);
        } finally {
          setSummoning(false);
          setSummoningTargetKey(null);
        }
        return;
      }

      if (leadItem?.installed && !leadItem.ready) {
        if (openDetailOnFallback) {
          if (leadItem.needsAuthorization.length > 0) {
            setPendingAuth({
              plugins: leadItem.needsAuthorization,
              agent: leadItem.agent,
              ready: false,
              prompt,
              teamPreset: team,
            });
          }
          setSelectedTarget(target);
        }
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
      availableTeamsById,
      currentAgent,
      ensureAgentInstalled,
      expertsBySlug,
      onSummonExpert,
      summoning,
    ],
  );

  const handleSummonSelected = useCallback(
    async (prompt?: string) => {
      if (!selectedTarget) return;
      await summonTarget(selectedTarget, prompt);
    },
    [selectedTarget, summonTarget],
  );

  const handleQuickChatExpert = useCallback(
    (slug: string) => {
      void summonTarget({ kind: "expert", slug }, undefined, {
        openDetailOnFallback: true,
      });
    },
    [summonTarget],
  );

  const handleQuickChatTeam = useCallback(
    (teamId: string) => {
      void summonTarget({ kind: "team", id: teamId }, undefined, {
        openDetailOnFallback: true,
      });
    },
    [summonTarget],
  );

  const handleUpdateExpert = useCallback(
    async (expert: ExpertStoreItem) => {
      if (!auth || !expert.latestVersionId || updating) return;
      setActionError(null);
      setUpdating(true);
      try {
        await api.installMarketplace(auth, expert.latestVersionId);
        onAgentsChanged?.();
        await loadCatalog();
        toast(
          expert.latestVersion
            ? `已将「${expert.name}」更新至 v${expert.latestVersion}`
            : `已更新「${expert.name}」`,
          "success",
        );
      } catch (err) {
        setActionError(errorMessageOf(err, "更新专家失败，请稍后重试"));
      } finally {
        setUpdating(false);
      }
    },
    [auth, loadCatalog, onAgentsChanged, toast, updating],
  );

  const handleUninstallExpert = useCallback(
    async (expert: ExpertStoreItem) => {
      if (!auth || uninstalling) return;
      setActionError(null);
      setUninstalling(true);
      try {
        await api.uninstallMarketplace(auth, expert.slug);
        setLocallyInstalled((prev) => {
          if (!prev.has(expert.slug)) return prev;
          const next = new Map(prev);
          next.delete(expert.slug);
          return next;
        });
        onAgentsChanged?.();
        await loadCatalog();
        setSelectedTarget(null);
        toast(`已卸载「${expert.name}」`, "success");
      } catch (err) {
        setActionError(errorMessageOf(err, "卸载专家失败，请稍后重试"));
      } finally {
        setUninstalling(false);
      }
    },
    [auth, loadCatalog, onAgentsChanged, toast, uninstalling],
  );

  const handleDeletePrivateExpert = useCallback(
    async (expert: ExpertStoreItem) => {
      if (!auth || uninstalling) return;
      setActionError(null);
      setUninstalling(true);
      try {
        await expertLocalApi.deletePrivateAgent(auth, expert.slug);
        onAgentsChanged?.();
        await loadCatalog();
        setSelectedTarget(null);
        toast(`已删除私用专家「${expert.name}」`, "success");
      } catch (err) {
        setActionError(errorMessageOf(err, "删除私用专家失败，请稍后重试"));
      } finally {
        setUninstalling(false);
      }
    },
    [auth, loadCatalog, onAgentsChanged, toast, uninstalling],
  );

  const retrySearch = useCallback(() => {
    setSearchRetryNonce((n) => n + 1);
  }, []);

  const clearSelectedIfAgent = useCallback((agentId: string) => {
    setSelectedTarget((prev) =>
      prev?.kind === "expert" && prev.slug === agentId ? null : prev,
    );
  }, []);

  return {
    privateAgents,
    loading,
    loadingMore,
    loadError,
    searchingBackend,
    searchError,
    retrySearch,
    activeMarketHasMore,
    loadCatalog,
    handleLoadMore,
    expertsBySlug,
    availableTeamsById,
    visibleScenarios,
    myExperts,
    mineUpdateCount,
    mineNeedsAuthCount,
    visibleMyExperts,
    availableCategories,
    effectiveCategory,
    categoryPills,
    filteredExperts,
    filteredTeams,
    selectedTarget,
    clearSelectedIfAgent,
    summoning,
    updating,
    uninstalling,
    summoningTargetKey,
    summonError,
    actionError,
    pendingAuth,
    openExpertDetail,
    openTeamDetail,
    closeDetail,
    handleOpenScenarioItem,
    handleSummonSelected,
    handleQuickChatExpert,
    handleQuickChatTeam,
    handleUpdateExpert,
    handleUninstallExpert,
    handleDeletePrivateExpert,
  };
}
