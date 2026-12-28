import { useCallback, useEffect, useMemo, useState } from "react";
import { usePersonalCatalog } from "../../hooks/useCodexNative";
import { api, apiErrorMessage } from "../../lib/api";
import { MARKETPLACE_PAGE_SIZE, fetchAllMarketplaceCatalog } from "../../lib/marketplace";
import { SKILL_STORE_CATEGORIES, type SkillStoreCategory } from "../../lib/skillCatalogMeta";
import { type ModelRates, ratesFromPublicModel } from "../../lib/skillRunCost";
import type {
  AuthSession,
  MarketplaceCard,
  MarketplaceInstalled,
  MarketplaceMyAgent,
  SkillSummary,
} from "../../lib/types";
import { normalizeAgentScope } from "../AgentScopePicker";
import {
  notifySkillsCatalogChanged,
  syncContainerHubSkills,
} from "../../lib/composerSkillsHelper";
import { useConfirm, useToast } from "../ui";
import type { WorkspaceFilterPill } from "../ui/WorkspaceFilterBar";
import {
  type UseWorkspaceSearchAndTabsResult,
  resolveEffectiveCategory,
} from "../ui/useWorkspaceSearchAndTabs";
import {
  type MarketplaceDetailWithPrecheck,
  buildInstallRiskConfirmOptions,
  evaluateSkillInstallSafety,
} from "./SkillDetailModal";
import { SKILL_RUN_MODEL } from "./SkillOptPanel";
import {
  type MineSkillFilter,
  type SkillStoreFilter,
  type StoreSkillItem,
  buildUnifiedCatalog,
} from "./skillsWorkspaceCatalog";

const NO_MATCHES: MarketplaceCard[] = [];

export interface SkillReadyGuidance {
  slug: string;
  displayName: string;
  kind: "installed" | "created";
}

export interface UseSkillsWorkspaceDataParams {
  auth: AuthSession | null;
  ws: UseWorkspaceSearchAndTabsResult<SkillStoreFilter, MineSkillFilter, string>;
  onAskInChat?: (text: string) => void;
  onSelectItemId: (id: string | null) => void;
  onSetReadyGuidance: (guidance: SkillReadyGuidance | null) => void;
}

export function useSkillsWorkspaceData({
  auth,
  ws,
  onAskInChat,
  onSelectItemId,
  onSetReadyGuidance,
}: UseSkillsWorkspaceDataParams) {
  const toast = useToast();
  const [confirmDialog, confirmDialogEl] = useConfirm();
  const { catalog, changes: personalChanges, error: catalogError } = usePersonalCatalog(auth);
  const personalIssue = personalChanges.issue ?? catalogError ??
    (catalog?.skillErrors ? `有 ${catalog.skillErrors} 个技能暂时无法读取，列表可能不完整。` : null);

  const [localSkills, setLocalSkills] = useState<SkillSummary[]>([]);
  const [marketplaceCards, setMarketplaceCards] = useState<MarketplaceCard[]>([]);
  const [marketResult, setMarketResult] = useState<{
    auth: AuthSession;
    query: string;
    cards: MarketplaceCard[];
  } | null>(null);
  const [installedList, setInstalledList] = useState<MarketplaceInstalled[]>([]);
  const [agents, setAgents] = useState<MarketplaceMyAgent[]>([]);
  const [rates, setRates] = useState<ModelRates | null>(null);

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);

  // 乐观更新态 + 正在执行操作中的技能集合
  const [optimisticInstalled, setOptimisticInstalled] = useState<Record<string, boolean>>({});
  const [optimisticEnabled, setOptimisticEnabled] = useState<Record<string, boolean>>({});
  const [busySlugs, setBusySlugs] = useState<ReadonlySet<string>>(() => new Set());

  const markBusy = useCallback((key: string, busy: boolean) => {
    setBusySlugs((prev) => {
      const next = new Set(prev);
      if (busy) next.add(key);
      else next.delete(key);
      return next;
    });
  }, []);

  // 拉取模型费率（仅用于高级工作台评测成本估算）
  useEffect(() => {
    if (!auth) return;
    let alive = true;
    api
      .getPublicModels(auth)
      .then(({ models }) => {
        if (alive) setRates(ratesFromPublicModel(models.find((m) => m.id === SKILL_RUN_MODEL)));
      })
      .catch(() => {
        /* best-effort: model rates only inform optional eval cost preview */
      });
    return () => {
      alive = false;
    };
  }, [auth]);

  // 并行拉取本地技能 + 社区市场技能 + 已安装列表 + 专家列表
  useEffect(() => {
    if (!auth || reloadTick < 0) {
      setLoading(false);
      return;
    }
    let alive = true;
    setLoading(true);
    setError(null);

    const listReq = api.listSkills(auth);
    const marketReq =
      typeof api.searchMarketplace === "function"
        ? fetchAllMarketplaceCatalog(
            (offset, limit) => api.searchMarketplace(auth, "", "skill", limit, offset),
            { pageSize: MARKETPLACE_PAGE_SIZE },
          ).catch(() => ({ results: [] as MarketplaceCard[], hasMore: false }))
        : Promise.resolve({ results: [] as MarketplaceCard[], hasMore: false });
    const installedReq =
      typeof api.listMarketplaceInstalled === "function"
        ? api.listMarketplaceInstalled(auth).catch(() => [] as MarketplaceInstalled[])
        : Promise.resolve([] as MarketplaceInstalled[]);
    const agentsReq =
      typeof api.listMyAgents === "function"
        ? api.listMyAgents(auth).catch(() => [] as MarketplaceMyAgent[])
        : Promise.resolve([] as MarketplaceMyAgent[]);

    Promise.all([listReq, marketReq, installedReq, agentsReq])
      .then(([skillsRes, marketRes, installedRes, agentsRes]) => {
        if (!alive) return;
        setLocalSkills(skillsRes);
        setMarketplaceCards(marketRes.results ?? []);
        setInstalledList(installedRes);
        setAgents(
          agentsRes.length > 0
            ? agentsRes
            : [
                {
                  id: "main",
                  slug: "main",
                  name: "全能助手",
                  description: "",
                  installed: true,
                  isDefault: true,
                },
              ],
        );
        setOptimisticInstalled({});
        setOptimisticEnabled({});
      })
      .catch((e) => {
        if (!alive) return;
        setError(apiErrorMessage(e, "加载技能失败"));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });

    return () => {
      alive = false;
    };
  }, [auth, reloadTick]);

  // 切词的第一帧就移除旧的远端命中，保留本地目录的即时匹配。
  const query = auth && ws.subView === "home" && typeof api.searchMarketplace === "function"
    ? ws.trimmedQuery : "";
  const matchesQuery = marketResult !== null && marketResult.auth === auth && marketResult.query === query;
  const searchedMarketCards = matchesQuery ? marketResult.cards : NO_MATCHES;
  const searchingMarket = Boolean(query) && !matchesQuery;
  useEffect(() => {
    setMarketResult(null);
    if (!auth || !query) return;
    let active = true;
    const timer = setTimeout(() => {
      void api
        .searchMarketplace(auth, query, "skill", 60)
        .then((res) => {
          if (active) setMarketResult({ auth, query, cards: res.results ?? [] });
        })
        .catch(() => {
          if (active) setMarketResult({ auth, query, cards: NO_MATCHES });
        });
    }, 250);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [auth, query]);

  const refreshData = useCallback(() => {
    setReloadTick((n) => n + 1);
  }, []);

  const effectiveMarketplaceCards = useMemo(() => {
    if (!ws.trimmedQuery || ws.subView !== "home" || searchedMarketCards.length === 0) {
      return marketplaceCards;
    }
    const bySlug = new Map<string, MarketplaceCard>();
    for (const card of marketplaceCards) {
      bySlug.set(card.slug.toLowerCase(), card);
    }
    for (const card of searchedMarketCards) {
      const key = card.slug.toLowerCase();
      if (!bySlug.has(key)) {
        bySlug.set(key, card);
      }
    }
    return [...bySlug.values()];
  }, [marketplaceCards, searchedMarketCards, ws.trimmedQuery, ws.subView]);

  const serverMatchedSlugs = useMemo(() => {
    const set = new Set<string>();
    if (ws.subView === "home" && ws.trimmedQuery) {
      for (const card of searchedMarketCards) {
        set.add(card.slug.toLowerCase());
      }
    }
    return set;
  }, [searchedMarketCards, ws.trimmedQuery, ws.subView]);

  const allItems = useMemo(
    () =>
      buildUnifiedCatalog(
        localSkills,
        effectiveMarketplaceCards,
        installedList,
        optimisticInstalled,
        optimisticEnabled,
        catalog?.skills,
      ),
    [localSkills, effectiveMarketplaceCards, installedList, optimisticInstalled, optimisticEnabled, catalog?.skills],
  );

  // 「我的技能」列表：所有本地技能 + 用户已安装的社区技能（自建优先、近期使用靠前）
  const myItems = useMemo(() => {
    const list = allItems.filter(
      (item) => item.isMine || item.localSkill !== null || item.installedRecord !== null,
    );
    const sourceRank = (item: StoreSkillItem) =>
      !item.isHub && item.writable ? 0 : item.isHub ? 1 : 2;
    return list.sort((a, b) => {
      const rankDiff = sourceRank(a) - sourceRank(b);
      if (rankDiff !== 0) return rankDiff;
      if (!a.isHub && a.writable) {
        const recencyDiff = (b.localSkill?.lastUsedAt ?? 0) - (a.localSkill?.lastUsedAt ?? 0);
        if (recencyDiff !== 0) return recencyDiff;
        const enabledDiff = Number(b.enabled) - Number(a.enabled);
        if (enabledDiff !== 0) return enabledDiff;
        const usageDiff = (b.localSkill?.useCount30d ?? 0) - (a.localSkill?.useCount30d ?? 0);
        if (usageDiff !== 0) return usageDiff;
      }
      return (
        b.featuredScore - a.featuredScore || a.displayName.localeCompare(b.displayName, "zh-CN")
      );
    });
  }, [allItems]);

  const mineUpdateCount = useMemo(() => myItems.filter((item) => item.hasUpdate).length, [myItems]);
  const mineWarningCount = useMemo(
    () => myItems.filter((item) => item.isRemovedFromStore).length,
    [myItems],
  );

  // 商店展示列表：严格过滤为市场公开技能
  const storeItems = useMemo(
    () => allItems.filter((item) => item.marketplaceCard !== null && !item.isRemovedFromStore),
    [allItems],
  );

  // 动态分类胶囊（隐藏空类目；存在社区发布技能时紧跟「全部」展示「社区发布」）
  const hasCommunitySkills = useMemo(
    () => storeItems.some((item) => item.isCommunity),
    [storeItems],
  );

  const availableCategories = useMemo(() => {
    const counts = new Map<SkillStoreCategory, number>();
    for (const item of storeItems) {
      counts.set(item.category, (counts.get(item.category) ?? 0) + 1);
    }
    return SKILL_STORE_CATEGORIES.filter((cat) => (counts.get(cat) ?? 0) > 0);
  }, [storeItems]);

  const availableFilterIds = useMemo<SkillStoreFilter[]>(
    () => [
      ...(hasCommunitySkills ? (["community"] as const) : []),
      ...availableCategories,
    ],
    [hasCommunitySkills, availableCategories],
  );

  const effectiveCategory = useMemo(
    () => resolveEffectiveCategory(ws.category, availableFilterIds),
    [ws.category, availableFilterIds],
  );

  const categoryPills = useMemo<WorkspaceFilterPill<"all" | SkillStoreFilter>[]>(
    () => [
      { id: "all", label: "全部" },
      ...(hasCommunitySkills
        ? [{ id: "community" as const, label: "社区发布", testId: "skill-category-community" }]
        : []),
      ...availableCategories.map((cat) => ({ id: cat, label: cat })),
    ],
    [hasCommunitySkills, availableCategories],
  );

  const normalizedQuery = ws.normalizedQuery;

  const matchesSearch = useCallback(
    (item: StoreSkillItem) => {
      if (!normalizedQuery) return true;
      if (serverMatchedSlugs.has(item.id)) return true;
      return (
        item.displayName.toLowerCase().includes(normalizedQuery) ||
        item.slug.toLowerCase().includes(normalizedQuery) ||
        item.summary.toLowerCase().includes(normalizedQuery) ||
        item.category.toLowerCase().includes(normalizedQuery) ||
        item.tags.some((t) => t.toLowerCase().includes(normalizedQuery))
      );
    },
    [normalizedQuery, serverMatchedSlugs],
  );

  // 横向精选卡行：取前 6 个高权重技能（搜索时隐藏，聚焦检索结果）
  const featuredItems = useMemo(() => {
    if (normalizedQuery) return [];
    return storeItems.slice(0, 6);
  }, [storeItems, normalizedQuery]);

  const recommendedItems = useMemo(
    () =>
      storeItems.filter((item) => {
        if (effectiveCategory === "community") {
          if (!item.isCommunity) return false;
        } else if (effectiveCategory !== "all" && item.category !== effectiveCategory) {
          return false;
        }
        return matchesSearch(item);
      }),
    [storeItems, effectiveCategory, matchesSearch],
  );

  const visibleMyItems = useMemo(
    () =>
      myItems.filter((item) => {
        if (ws.mineFilter === "created" && !(!item.isHub && item.writable)) return false;
        if (ws.mineFilter === "hub" && !item.isHub) return false;
        if (ws.mineFilter === "disabled" && item.enabled) return false;
        return matchesSearch(item);
      }),
    [myItems, ws.mineFilter, matchesSearch],
  );

  const trySkillInChat = useCallback(
    (slug: string, displayName: string) => {
      if (!onAskInChat) return;
      onAskInChat(`请使用技能「${displayName}」（/${slug}）帮我处理接下来的任务：`);
    },
    [onAskInChat],
  );

  const installMarketplaceSkill = useCallback(
    async (item: StoreSkillItem): Promise<boolean> => {
      if (!auth) return false;
      const key = item.id;
      if (busySlugs.has(key)) return false;
      markBusy(key, true);
      let optimisticApplied = false;
      try {
        const detail = (await api.getMarketplaceDetail(
          auth,
          item.slug,
        )) as MarketplaceDetailWithPrecheck;
        const safety = evaluateSkillInstallSafety(detail);
        if (safety.needsConfirm) {
          const confirmed = await confirmDialog(
            buildInstallRiskConfirmOptions(item.displayName, safety),
          );
          if (!confirmed) return false;
        }
        optimisticApplied = true;
        setOptimisticInstalled((prev) => ({ ...prev, [key]: true }));
        setOptimisticEnabled((prev) => ({ ...prev, [key]: true }));
        await api.installMarketplace(auth, detail.versionId, ["main"]);
        await syncContainerHubSkills(auth);
        notifySkillsCatalogChanged();
        onSetReadyGuidance({ slug: item.slug, displayName: item.displayName, kind: "installed" });
        toast(
          `已安装技能「${item.displayName}」，对话中自动生效，输入 /${item.slug} 也可直接指定`,
          "success",
          onAskInChat
            ? {
                actionLabel: "去对话里试试",
                onAction: () => trySkillInChat(item.slug, item.displayName),
              }
            : undefined,
        );
        refreshData();
        return true;
      } catch (e) {
        if (optimisticApplied) {
          setOptimisticInstalled((prev) => {
            const next = { ...prev };
            delete next[key];
            return next;
          });
          setOptimisticEnabled((prev) => {
            const next = { ...prev };
            delete next[key];
            return next;
          });
        }
        toast(apiErrorMessage(e, "安装技能失败", "toast"), "error");
        return false;
      } finally {
        markBusy(key, false);
      }
    },
    [
      auth,
      busySlugs,
      confirmDialog,
      markBusy,
      toast,
      refreshData,
      onAskInChat,
      trySkillInChat,
      onSetReadyGuidance,
    ],
  );

  const uninstallMarketplaceSkill = useCallback(
    async (item: StoreSkillItem): Promise<boolean> => {
      if (!auth) return false;
      const key = item.id;
      if (busySlugs.has(key)) return false;
      const confirmed = await confirmDialog({
        title: `卸载市场技能「${item.displayName}」？`,
        body: item.isRemovedFromStore
          ? "该技能已下架或被撤销，卸载后将立即清理容器本地文件且无法再次重新安装。"
          : "卸载后将移除该市场技能及其自定义专家分配，并立即清理容器本地文件；后续可随时在技能商店重新安装。",
        confirmText: "确认卸载",
        danger: true,
      });
      if (!confirmed) return false;
      markBusy(key, true);
      setOptimisticEnabled((prev) => ({ ...prev, [key]: false }));
      setOptimisticInstalled((prev) => ({ ...prev, [key]: false }));
      try {
        await api.uninstallMarketplace(auth, item.slug);
        await syncContainerHubSkills(auth);
        notifySkillsCatalogChanged();
        toast(`已卸载市场技能「${item.displayName}」`, "success");
        refreshData();
        return true;
      } catch (e) {
        setOptimisticEnabled((prev) => ({ ...prev, [key]: true }));
        setOptimisticInstalled((prev) => ({ ...prev, [key]: true }));
        toast(apiErrorMessage(e, "卸载失败", "toast"), "error");
        return false;
      } finally {
        markBusy(key, false);
      }
    },
    [auth, busySlugs, confirmDialog, markBusy, toast, refreshData],
  );

  const upgradeMarketplaceSkill = useCallback(
    async (item: StoreSkillItem): Promise<boolean> => {
      if (!auth) return false;
      const key = item.id;
      if (busySlugs.has(key)) return false;
      markBusy(key, true);
      try {
        const detail =
          typeof api.getMarketplaceDetail === "function"
            ? ((await api
                .getMarketplaceDetail(auth, item.slug)
                .catch(() => null)) as MarketplaceDetailWithPrecheck | null)
            : null;
        if (detail) {
          const safety = evaluateSkillInstallSafety(detail);
          if (safety.needsConfirm) {
            const confirmed = await confirmDialog(
              buildInstallRiskConfirmOptions(item.displayName, safety),
            );
            if (!confirmed) return false;
          }
        }
        const targetVersionId = item.latestVersionId ?? detail?.versionId;
        if (!targetVersionId) {
          toast("未获取到最新版本信息，请刷新后重试", "error");
          return false;
        }
        const currentScope = normalizeAgentScope(
          item.installedRecord?.agentIds ?? item.localSkill?.agentIds,
        );
        const scopeForUpgrade = currentScope.length > 0 ? currentScope : ["main"];
        const res = await api.installMarketplace(auth, targetVersionId, scopeForUpgrade, true);
        await syncContainerHubSkills(auth);
        notifySkillsCatalogChanged();
        const nextVer = res?.version ?? item.latestVersion ?? detail?.version ?? null;
        toast(
          nextVer
            ? `已将技能「${item.displayName}」更新至 v${nextVer}`
            : `已更新技能「${item.displayName}」`,
          "success",
        );
        refreshData();
        return true;
      } catch (e) {
        toast(apiErrorMessage(e, "更新技能失败", "toast"), "error");
        return false;
      } finally {
        markBusy(key, false);
      }
    },
    [auth, busySlugs, confirmDialog, markBusy, toast, refreshData],
  );

  const toggleSkillEnabled = useCallback(
    async (item: StoreSkillItem, nextChecked: boolean): Promise<boolean> => {
      if (!auth) return false;
      const key = item.id;
      if (busySlugs.has(key)) return false;

      if (!item.installed && item.marketplaceCard) {
        if (!nextChecked) return false;
        return installMarketplaceSkill(item);
      }

      if (item.writable && !item.isHub) {
        const prevEnabled = item.enabled;
        markBusy(key, true);
        setOptimisticEnabled((prev) => ({ ...prev, [key]: nextChecked }));
        try {
          const defaultAgentId = agents[0]?.id ?? "main";
          const nextAgentIds = nextChecked
            ? normalizeAgentScope(item.localSkill?.agentIds).length > 0
              ? normalizeAgentScope(item.localSkill?.agentIds)
              : [defaultAgentId]
            : [];
          await api.updateSkill(auth, item.slug, { agentIds: nextAgentIds });
          notifySkillsCatalogChanged();
          toast(
            nextChecked ? `已启用技能「${item.displayName}」` : `已停用技能「${item.displayName}」`,
            "success",
          );
          setLocalSkills((prev) =>
            prev.map((s) => (s.name.toLowerCase() === key ? { ...s, agentIds: nextAgentIds } : s)),
          );
          return true;
        } catch (e) {
          setOptimisticEnabled((prev) => ({ ...prev, [key]: prevEnabled }));
          toast(apiErrorMessage(e, nextChecked ? "启用失败" : "停用失败", "toast"), "error");
          return false;
        } finally {
          markBusy(key, false);
        }
      }

      if (item.isHub) {
        if (!nextChecked) {
          return uninstallMarketplaceSkill(item);
        }
        return installMarketplaceSkill(item);
      }

      return false;
    },
    [auth, busySlugs, installMarketplaceSkill, uninstallMarketplaceSkill, markBusy, agents, toast],
  );

  const handleQuickAction = useCallback(
    (item: StoreSkillItem) => {
      if (!item.installed) {
        void installMarketplaceSkill(item);
        return;
      }
      if (!item.enabled && item.writable && !item.isHub) {
        void toggleSkillEnabled(item, true);
        return;
      }
      onSelectItemId(item.id);
    },
    [installMarketplaceSkill, toggleSkillEnabled, onSelectItemId],
  );

  const handleDeleteSkill = useCallback(
    async (item: StoreSkillItem): Promise<boolean> => {
      if (!auth) return false;
      const ok = await confirmDialog({
        title: `删除技能「${item.displayName}」？`,
        body: `技能标识 ${item.slug}。删除后专家将不再使用它，且无法恢复。`,
        confirmText: "删除",
        danger: true,
      });
      if (!ok) return false;
      try {
        await api.deleteSkill(auth, item.slug);
        notifySkillsCatalogChanged();
        toast(`已删除技能「${item.displayName}」`, "success");
        refreshData();
        return true;
      } catch (e) {
        toast(apiErrorMessage(e, "删除失败", "toast"), "error");
        return false;
      }
    },
    [auth, confirmDialog, toast, refreshData],
  );

  const handleArchiveSkill = useCallback(
    async (item: StoreSkillItem) => {
      if (!auth || typeof api.archiveSkill !== "function") return;
      try {
        await api.archiveSkill(auth, item.slug, "manual_archive");
        notifySkillsCatalogChanged();
        toast(`已收纳技能「${item.displayName}」，随时可在已归档技能中恢复`, "success");
        refreshData();
      } catch (e) {
        toast(apiErrorMessage(e, "归档失败", "toast"), "error");
      }
    },
    [auth, toast, refreshData],
  );

  return {
    confirmDialogEl,
    personalChanges,
    personalIssue,
    localSkills,
    searchingMarket,
    agents,
    rates,
    loading,
    error,
    busySlugs,
    refreshData,
    allItems,
    myItems,
    mineUpdateCount,
    mineWarningCount,
    storeItems,
    effectiveCategory,
    categoryPills,
    featuredItems,
    recommendedItems,
    visibleMyItems,
    trySkillInChat,
    installMarketplaceSkill,
    uninstallMarketplaceSkill,
    upgradeMarketplaceSkill,
    toggleSkillEnabled,
    handleQuickAction,
    handleDeleteSkill,
    handleArchiveSkill,
  };
}
