import "../../styles/expert-store.css";
import {
  ArrowUpCircle,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  CircleHelp,
  LogIn,
  MessageSquare,
  Plus,
  Rocket,
  Search,
  SlidersHorizontal,
  Sparkles,
  UserCheck,
  UserPlus,
  Users,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { type Agent, MAIN_AGENT, agentFromApiRow } from "../../lib/agents";
import { api, apiErrorMessage } from "../../lib/api";
import {
  EXPERT_CATALOG,
  EXPERT_CATEGORIES,
  EXPERT_SCENARIOS,
  type ExpertCategoryId,
  type ExpertTeamPreset,
  normalizeExpertCategory,
  resolveAvailableExpertTeams,
  resolveExpertMeta,
} from "../../lib/expertCatalog";
import {
  type LocalAgentRecord,
  expertLocalApi,
  localPrivateAgentToAgent,
} from "../../lib/expertLocalApi";
import { formatInstallCount } from "../../lib/marketplace";
import { PRODUCT_CAPABILITIES, type ProductFeatureId } from "../../lib/productCapabilities";
import type {
  AuthSession,
  MarketplaceCard,
  MarketplaceInstalled,
  MarketplaceMyAgent,
  MarketplaceMyPublish,
} from "../../lib/types";
import { cn } from "../../lib/utils";
import {
  CommunityPublishModal,
  type PublishAgentPreset,
  useScopedPublishes,
} from "../publish";
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  EmptyState,
  IconButton,
  Notice,
  Spinner,
  Tooltip,
  WorkspacePageShell,
  useToast,
} from "../ui";
import { ExpertAvatar } from "../ui/ExpertAvatar";
import { ExpertDetailView, type ExpertStoreItem } from "./ExpertDetailView";
import {
  type ExpertPrivateFormInitial,
  ExpertPrivateFormModal,
} from "./ExpertPrivateFormModal";
import { ExpertTeamsGrid } from "./ExpertTeamsGrid";
import { type MyExpertsFilterId, MyExpertsView } from "./MyExpertsView";
import {
  WorkspaceAiAssistModal,
  type WorkspaceAiAssistMode,
} from "./WorkspaceAiAssistModal";
import { WorkspaceActionMenuItem, WorkspaceSearchInput } from "./WorkspaceHeaderPrimitives";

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
  onAskInChat?: (text: string) => void;
  onOpenMobileNav?: () => void;
  sidebarCollapsed?: boolean;
  onExpandSidebar?: () => void;
  sessionUnreadCount?: number;
  onOpenHelp?: (featureId: ProductFeatureId) => void;
  onRequireLogin?: () => void;
}

type StoreMode = "experts" | "teams";
type ExpertsSubView = "home" | "mine";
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

const MARKET_PAGE_SIZE = 50;
const SEARCH_DEBOUNCE_MS = 250;
const MAX_PREVIEW_AVATARS = 4;

function mergeMarketCards(
  prev: readonly MarketplaceCard[],
  incoming: readonly MarketplaceCard[],
): MarketplaceCard[] {
  const seen = new Set(prev.map((c) => c.slug));
  const merged = [...prev];
  for (const card of incoming) {
    if (!seen.has(card.slug)) {
      seen.add(card.slug);
      merged.push(card);
    }
  }
  return merged;
}

function hasMoreFromSearchResponse(
  res: { results?: readonly MarketplaceCard[]; hasMore?: boolean },
  pageSize: number,
): boolean {
  if (typeof res.hasMore === "boolean") return res.hasMore;
  return (res.results?.length ?? 0) >= pageSize;
}

function errorMessageOf(err: unknown, fallback: string): string {
  return apiErrorMessage(err, fallback);
}

function buildExpertStoreItems(args: {
  myAgents: readonly MarketplaceMyAgent[];
  myAgentsLoaded: boolean;
  privateAgents: readonly LocalAgentRecord[];
  installedRows: readonly MarketplaceInstalled[];
  marketCards: readonly MarketplaceCard[];
  knownAgents: readonly Agent[];
  locallyInstalled: ReadonlyMap<string, LocalInstallState>;
}): ExpertStoreItem[] {
  const {
    myAgents,
    myAgentsLoaded,
    privateAgents,
    installedRows,
    marketCards,
    knownAgents,
    locallyInstalled,
  } = args;

  const myBySlug = new Map<string, MarketplaceMyAgent>();
  for (const row of myAgents) {
    const key = (row.slug || row.id || "").trim();
    if (key) myBySlug.set(key, row);
  }

  const privateBySlug = new Map<string, LocalAgentRecord>();
  for (const row of privateAgents) {
    if (row.source !== "private") continue;
    const key = row.id.trim();
    if (key) privateBySlug.set(key, row);
  }

  const installedBySlug = new Map<string, MarketplaceInstalled>();
  for (const row of installedRows) {
    if (row.kind !== "agent") continue;
    const key = row.slug.trim();
    if (key) installedBySlug.set(key, row);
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
    if (!key) continue;
    // Platform presets gated off by backend (absent from authoritative myAgents)
    // must not sneak back in through generic marketplace search results.
    if (card.preset && myAgentsLoaded && !myBySlug.has(key)) continue;
    marketBySlug.set(key, card);
  }

  const orderedSlugs: string[] = [];
  const seen = new Set<string>();
  const pushSlug = (slug: string) => {
    const normalized = slug.trim();
    if (!normalized || seen.has(normalized)) return;
    seen.add(normalized);
    orderedSlugs.push(normalized);
  };

  // Authoritative sources only — NEVER fabricate installed experts from EXPERT_CATALOG.
  for (const row of myAgents) pushSlug(row.slug || row.id);
  for (const row of privateAgents) {
    if (row.source === "private") pushSlug(row.id);
  }
  if (!myAgentsLoaded) {
    for (const agent of knownAgents) pushSlug(agent.id);
  }
  for (const [slug] of marketBySlug) {
    pushSlug(slug);
  }

  return orderedSlugs.map((slug) => {
    const myRow = myBySlug.get(slug);
    const privateRow = privateBySlug.get(slug);
    const installedRow = installedBySlug.get(slug);
    const knownRow = myAgentsLoaded ? undefined : knownBySlug.get(slug);
    const marketRow = marketBySlug.get(slug);
    const isPrivate = Boolean(privateRow && !myRow && slug !== "main");

    const rawTags = marketRow?.tags?.filter((t) => Boolean(t.trim())) ?? [];
    const rawUseCases = marketRow?.useCases?.filter((u) => Boolean(u.trim())) ?? [];
    const fallbackCapabilities = isPrivate
      ? ["个人私用", "定制人设"]
      : rawTags.length > 0
        ? rawTags.slice(0, 4)
        : rawUseCases.slice(0, 3);

    const authoritativeName =
      myRow?.name || privateRow?.displayName || knownRow?.name || marketRow?.name;
    const authoritativeDescription =
      myRow?.description ||
      privateRow?.description ||
      knownRow?.description ||
      marketRow?.description;

    const meta = resolveExpertMeta(slug, {
      displayName: authoritativeName,
      nickname: isPrivate ? "私用专家" : undefined,
      description: authoritativeDescription,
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
      !isPrivate && (myRow?.preset || knownRow?.preset || marketRow?.preset),
    );
    const installed = Boolean(
      isDefault ||
        isPrivate ||
        preset ||
        myRow?.installed ||
        Boolean(installedRow) ||
        knownRow?.installed ||
        Boolean(localInstall),
    );
    const ready = isPrivate
      ? true
      : (myRow?.capabilityReadiness?.ready ??
        installedRow?.capabilityReadiness?.ready ??
        knownRow?.ready ??
        localInstall?.ready ??
        true);
    const needsAuthorization = isPrivate
      ? []
      : (myRow?.capabilityReadiness?.needsAuthorization ??
        installedRow?.capabilityReadiness?.needsAuthorization ??
        knownRow?.needsAuthorization ??
        localInstall?.needsAuthorization ??
        []);

    // Keep displayName strictly aligned with authoritative backend / AgentPicker naming.
    const displayName = authoritativeName?.trim() || meta.displayName;
    const description = authoritativeDescription?.trim() || meta.description;
    const source: ExpertStoreItem["source"] = isDefault
      ? "default"
      : isPrivate
        ? "private"
        : preset
          ? "preset"
          : "marketplace";

    const version = installedRow?.version ?? null;
    const latestVersion = installedRow?.latestVersion ?? null;
    const latestVersionId = installedRow?.latestVersionId ?? null;
    const hasUpdate = Boolean(
      installed &&
        !isPrivate &&
        !isDefault &&
        latestVersionId &&
        installedRow?.versionId &&
        latestVersionId !== installedRow.versionId &&
        latestVersion &&
        latestVersion !== version,
    );

    const baseAgent: Agent = isDefault
      ? MAIN_AGENT
      : isPrivate && privateRow
        ? {
            ...localPrivateAgentToAgent(privateRow),
            name: displayName,
            description,
            starters: [...meta.samplePrompts],
          }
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
      nickname: isPrivate ? "私用专家" : meta.nickname,
      avatarUrl: isPrivate ? "" : meta.avatarUrl,
      avatarEmoji:
        privateRow?.avatarEmoji ?? myRow?.avatarEmoji ?? knownRow?.avatarEmoji ?? null,
      category: marketRow?.category
        ? normalizeExpertCategory(marketRow.category)
        : meta.category,
      tagline: isPrivate ? description : meta.tagline,
      description,
      capabilities: meta.capabilities,
      samplePrompts: meta.samplePrompts,
      installed,
      preset,
      isDefault,
      ready,
      needsAuthorization,
      fromMarketplace: Boolean(marketRow || installedRow) && !isPrivate,
      source,
      model: privateRow?.model ?? null,
      version,
      latestVersion,
      latestVersionId,
      hasUpdate,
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

const QUICK_CHAT_BTN_CLASS =
  "expert-quick-chat-btn ml-auto inline-flex h-7 shrink-0 cursor-pointer items-center justify-center gap-1 whitespace-nowrap rounded-full border border-border bg-hover px-2.5 text-caption font-medium leading-none text-fg transition-[transform,background-color,border-color,color] duration-150 hover:enabled:border-fg hover:enabled:bg-fg hover:enabled:text-bg active:enabled:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 disabled:cursor-not-allowed disabled:opacity-55 data-[loading=true]:disabled:cursor-wait data-[active=true]:border-accent/25 data-[active=true]:bg-accent-soft data-[active=true]:text-accent data-[active=true]:hover:enabled:border-accent data-[active=true]:hover:enabled:bg-accent data-[active=true]:hover:enabled:text-accent-fg [@media(hover:none)]:min-h-8 [@media(hover:none)]:px-3";

function isExpertQuickChatReady(item: ExpertStoreItem): boolean {
  return Boolean(
    item.installed && item.ready !== false && item.needsAuthorization.length === 0,
  );
}

function isTeamQuickChatReady(
  team: ExpertTeamPreset,
  expertsBySlug: ReadonlyMap<string, ExpertStoreItem>,
): boolean {
  const leadSlug = team.memberSlugs[0] ?? "main";
  const leadItem = expertsBySlug.get(leadSlug);
  if (!leadItem) return true;
  return isExpertQuickChatReady(leadItem);
}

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
  const toast = useToast();
  const publishes = useScopedPublishes(auth, "agent");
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

  const [subView, setSubView] = useState<ExpertsSubView>("home");
  const [mineFilter, setMineFilter] = useState<MyExpertsFilterId>("all");
  const [mineSearchOpen, setMineSearchOpen] = useState(false);
  const [mode, setMode] = useState<StoreMode>("experts");
  const [selectedCategory, setSelectedCategory] = useState<CategoryFilter>("all");
  const [search, setSearch] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [searchMarketCards, setSearchMarketCards] = useState<MarketplaceCard[] | null>(null);
  const [searchHasMore, setSearchHasMore] = useState(false);
  const [searchingBackend, setSearchingBackend] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [searchRetryNonce, setSearchRetryNonce] = useState(0);
  const [scenariosAtEnd, setScenariosAtEnd] = useState(false);

  const [selectedTarget, setSelectedTarget] = useState<SelectedTarget>(null);
  const [summoning, setSummoning] = useState(false);
  const [updating, setUpdating] = useState(false);
  const [uninstalling, setUninstalling] = useState(false);
  const [summoningTargetKey, setSummoningTargetKey] = useState<string | null>(null);
  const [summonError, setSummonError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [pendingAuth, setPendingAuth] = useState<PendingAuthSummon | null>(null);

  const [aiAssistMode, setAiAssistMode] = useState<WorkspaceAiAssistMode | null>(null);
  const [privateModal, setPrivateModal] = useState<{
    open: boolean;
    mode: "create" | "edit";
    initialExpert: ExpertPrivateFormInitial | null;
  }>({ open: false, mode: "create", initialExpert: null });

  const [publishModal, setPublishModal] = useState<{
    open: boolean;
    initialAgent: PublishAgentPreset | null;
    revisionOf: MarketplaceMyPublish | null;
  }>({ open: false, initialAgent: null, revisionOf: null });

  const loadEpochRef = useRef(0);
  const searchEpochRef = useRef(0);
  const mineSearchInputRef = useRef<HTMLInputElement | null>(null);

  const openMyExperts = useCallback((initialFilter: MyExpertsFilterId = "all") => {
    setSearch("");
    setMineSearchOpen(false);
    setMineFilter(initialFilter);
    setSubView("mine");
  }, []);

  const backToHomeStore = useCallback(() => {
    setSubView("home");
    setMineFilter("all");
    setMineSearchOpen(false);
    setSearch("");
  }, []);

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
      api.searchMarketplace(auth, "", "agent", MARKET_PAGE_SIZE),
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
      const res = marketResult.value as { results?: MarketplaceCard[]; hasMore?: boolean };
      setMarketCards(res.results ?? []);
      setMarketHasMore(hasMoreFromSearchResponse(res, MARKET_PAGE_SIZE));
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

  const trimmedQuery = search.trim();

  useEffect(() => {
    if (!auth || subView !== "home") {
      setDebouncedQuery("");
      setSearchMarketCards(null);
      setSearchHasMore(false);
      setSearchingBackend(false);
      setSearchError(null);
      return;
    }
    if (!trimmedQuery) {
      setDebouncedQuery("");
      setSearchMarketCards(null);
      setSearchHasMore(false);
      setSearchingBackend(false);
      setSearchError(null);
      return;
    }
    const timer = window.setTimeout(() => {
      setDebouncedQuery(trimmedQuery);
    }, SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [auth, subView, trimmedQuery]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: searchRetryNonce 仅作为搜索重试触发器
  useEffect(() => {
    if (!auth || subView !== "home" || !debouncedQuery) return;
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
  }, [auth, subView, debouncedQuery, searchRetryNonce]);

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
    if (mineFilter === "published") return [];
    return myExperts.filter((item) => {
      if (mineFilter === "private" && item.source !== "private") return false;
      if (mineFilter === "community" && item.source !== "marketplace") return false;
      if (mineFilter === "official" && item.source !== "preset" && item.source !== "default") {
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
  }, [myExperts, mineFilter, trimmedQuery]);

  // Scope items for category counts on home storefront
  const availableCategories = useMemo(() => {
    const counts = new Map<ExpertCategoryId, number>();
    if (mode === "experts") {
      for (const item of allExperts) {
        counts.set(item.category, (counts.get(item.category) ?? 0) + 1);
      }
    } else {
      for (const team of availableTeams) {
        counts.set(team.category, (counts.get(team.category) ?? 0) + 1);
      }
    }
    return EXPERT_CATEGORIES.filter((cat) => (counts.get(cat.id) ?? 0) > 0);
  }, [allExperts, mode, availableTeams]);

  // Reset category filter if it becomes empty after switching mode
  useEffect(() => {
    if (
      selectedCategory !== "all" &&
      !availableCategories.some((cat) => cat.id === selectedCategory)
    ) {
      setSelectedCategory("all");
    }
  }, [availableCategories, selectedCategory]);

  const filteredExperts = useMemo(() => {
    return allExperts.filter((item) => {
      if (selectedCategory !== "all" && item.category !== selectedCategory) return false;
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
  }, [allExperts, selectedCategory, trimmedQuery, backendMatchedSlugs]);

  const filteredTeams = useMemo(() => {
    return availableTeams.filter((team) => {
      if (selectedCategory !== "all" && team.category !== selectedCategory) return false;
      return matchesQuery(trimmedQuery, [
        team.name,
        team.nickname,
        team.id,
        team.description,
        ...team.capabilities,
      ]);
    });
  }, [availableTeams, selectedCategory, trimmedQuery]);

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
      target: NonNullable<SelectedTarget>,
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
              if (openDetailOnFallback) {
                setSelectedTarget(target);
              }
              return;
            }
            onSummonExpert({ agent, prompt, teamPreset: null });
          } catch (err) {
            setSummonError(errorMessageOf(err, "自动安装专家失败，请稍后重试"));
            if (openDetailOnFallback) {
              setSelectedTarget(target);
            }
          } finally {
            setSummoning(false);
            setSummoningTargetKey(null);
          }
          return;
        }

        if (item.installed && !item.ready) {
          if (openDetailOnFallback) {
            setSelectedTarget(target);
          }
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
            if (openDetailOnFallback) {
              setSelectedTarget(target);
            }
            return;
          }
          onSummonExpert({ agent, prompt, teamPreset: team });
        } catch (err) {
          setSummonError(errorMessageOf(err, "准备专家团成员失败，请稍后重试"));
          if (openDetailOnFallback) {
            setSelectedTarget(target);
          }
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
      void loadCatalog();
      const label = record.displayName?.trim() || record.id;
      toast(
        savedMode === "edit"
          ? `已保存私用专家「${label}」`
          : `已创建私用专家「${label}」`,
        "success",
      );
    },
    [loadCatalog, onAgentsChanged, toast],
  );

  const handlePrivateModalDeleted = useCallback(
    (agentId: string) => {
      onAgentsChanged?.();
      void loadCatalog();
      setSelectedTarget((prev) =>
        prev?.kind === "expert" && prev.slug === agentId ? null : prev,
      );
      toast("已删除私用专家", "success");
    },
    [loadCatalog, onAgentsChanged, toast],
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
      const localRow = privateAgents.find((row) => row.id === expert.slug);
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
    [openPublishModal, privateAgents],
  );

  const handlePublished = useCallback(() => {
    void publishes.refresh();
    void loadCatalog();
    onAgentsChanged?.();
  }, [loadCatalog, onAgentsChanged, publishes.refresh]);

  const privateFormElement = auth ? (
    <ExpertPrivateFormModal
      open={privateModal.open}
      auth={auth}
      mode={privateModal.mode}
      initialExpert={privateModal.initialExpert}
      onClose={() =>
        setPrivateModal((prev) => ({ ...prev, open: false }))
      }
      onSaved={handlePrivateSaved}
      onDeleted={handlePrivateModalDeleted}
    />
  ) : null;

  const publishModalElement = auth ? (
    <CommunityPublishModal
      open={publishModal.open}
      onOpenChange={(open) =>
        setPublishModal((prev) =>
          open
            ? { ...prev, open: true }
            : { open: false, initialAgent: null, revisionOf: null },
        )
      }
      auth={auth}
      kind="agent"
      initialAgent={publishModal.initialAgent}
      privateAgents={privateAgents}
      revisionOf={publishModal.revisionOf}
      existingPublishes={publishes.items}
      onPublished={handlePublished}
    />
  ) : null;
  const sharedModalsElement = (
    <>
      {aiAssistMode && onAskInChat && (
        <WorkspaceAiAssistModal
          open={Boolean(aiAssistMode)}
          kind="agent"
          mode={aiAssistMode}
          onClose={() => setAiAssistMode(null)}
          onSubmitPrompt={(prompt) => onAskInChat(prompt)}
          onSwitchToManualCreate={openCreatePrivateModal}
          onSwitchToManualPublish={() => openPublishModal()}
        />
      )}
      {privateFormElement}
      {publishModalElement}
    </>
  );

  const renderAddMenu = (menuMode: "home" | "mine") => (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        {menuMode === "home" ? (
          <Button
            variant="primary"
            size="sm"
            data-testid="experts-add-menu-trigger"
            className="shrink-0 gap-1.5 rounded-xl px-3"
          >
            <Plus size={14} strokeWidth={2.1} aria-hidden="true" />
            <span>添加专家</span>
            <ChevronDown size={13} strokeWidth={2} aria-hidden="true" />
          </Button>
        ) : (
          <button
            type="button"
            data-testid="experts-add-menu-trigger"
            className="inline-flex h-7 items-center gap-1 rounded-full px-2.5 text-body font-medium text-fg transition-colors hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <span>管理</span>
          </button>
        )}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-[17rem]">
        {onAskInChat ? (
          <>
            <WorkspaceActionMenuItem
              testId="experts-menu-ai-create"
              icon={Sparkles}
              title="AI 帮我定制专家"
              description="说清角色目标，助手一步步帮你配好"
              recommended
              accent
              onSelect={() => setAiAssistMode("create")}
            />
            <WorkspaceActionMenuItem
              testId="experts-menu-ai-publish"
              icon={Rocket}
              title="AI 帮我发布到社区"
              description="自动打磨人设、配置能力并提交审核"
              accent
              onSelect={() => setAiAssistMode("publish")}
            />
          </>
        ) : (
          <WorkspaceActionMenuItem
            testId="experts-menu-publish-community"
            icon={Rocket}
            title="发布专家到社区"
            description="填写专家设定并提交社区审核分享"
            accent
            onSelect={() => openPublishModal()}
          />
        )}
        <DropdownMenuSeparator />
        <WorkspaceActionMenuItem
          testId="experts-menu-manual-create"
          icon={UserPlus}
          title="手动新建私用专家"
          description="表单填写称呼、头像与角色设定"
          onSelect={openCreatePrivateModal}
        />
        {menuMode === "home" ? (
          <WorkspaceActionMenuItem
            testId="experts-menu-my-experts"
            icon={SlidersHorizontal}
            title="我的专家与发布记录"
            description="查看私用、已安装专家与审核进度"
            badge={
              publishes.pendingCount > 0 ? (
                <span className="shrink-0 rounded-full bg-accent-soft px-1.5 py-0.5 text-micro font-medium tabular-nums text-accent">
                  {publishes.pendingCount} 待审
                </span>
              ) : undefined
            }
            onSelect={() =>
              openMyExperts(publishes.pendingCount > 0 ? "published" : "all")
            }
          />
        ) : (
          onAskInChat && (
            <WorkspaceActionMenuItem
              testId="experts-menu-publish-community"
              icon={Rocket}
              title="手动发布专家到社区"
              description="填写专家设定并提交社区审核分享"
              onSelect={() => openPublishModal()}
            />
          )
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );

  // Detail View
  if (selectedTarget && auth) {
    const detailExpert =
      selectedTarget.kind === "expert"
        ? (expertsBySlug.get(selectedTarget.slug) ?? null)
        : null;
    const detailTeam =
      selectedTarget.kind === "team"
        ? (availableTeamsById.get(selectedTarget.id) ?? null)
        : null;
    const teamMembers = detailTeam
      ? detailTeam.memberSlugs
          .map((slug) => expertsBySlug.get(slug))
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
            isCurrent={Boolean(detailExpert && detailExpert.slug === currentAgent.id)}
            summoning={summoning}
            updating={updating}
            uninstalling={uninstalling}
            summonError={summonError}
            actionError={actionError}
            pendingAuthPlugins={pendingAuth?.plugins ?? []}
            pendingAuthReady={pendingAuth?.ready}
            onBack={() => {
              setSelectedTarget(null);
              setSummonError(null);
              setActionError(null);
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
            onUpdate={(exp) => void handleUpdateExpert(exp)}
            onUninstall={(exp) => void handleUninstallExpert(exp)}
            onEditPrivate={openEditPrivateModal}
            onDeletePrivate={(exp) => void handleDeletePrivateExpert(exp)}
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

  // Secondary View: 「我的专家」（与「我的技能 / 我的插件」1:1 对称：单层顶栏 + 5 栏管理筛选 + 双列卡片）
  if (auth && subView === "mine") {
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
                onClick={backToHomeStore}
                aria-label="返回专家商店"
                className="oc-skill-circle-btn size-8"
              >
                <ChevronLeft size={17} strokeWidth={2} aria-hidden="true" />
              </button>
              <h1 className="truncate text-title font-semibold tracking-tight text-fg">
                我的专家
              </h1>
              {!loading && (
                <span
                  data-testid="my-experts-header-count"
                  className="inline-flex items-center rounded-full bg-hover px-2 py-0.5 text-caption font-medium tabular-nums text-muted"
                >
                  {myExperts.length}
                </span>
              )}
            </div>
          }
          headerRight={
            <div className="flex items-center gap-2">
              <WorkspaceSearchInput
                value={search}
                onChange={setSearch}
                placeholder="搜索我的专家"
                ariaLabel="搜索我的专家"
              />
              <div className="oc-skill-pill-bar">
                {renderAddMenu("mine")}
                <span className="h-3.5 w-px bg-border sm:hidden" aria-hidden="true" />
                <button
                  type="button"
                  aria-label="展开搜索"
                  aria-expanded={mineSearchOpen}
                  onClick={() => {
                    setMineSearchOpen((v) => !v);
                    setTimeout(() => mineSearchInputRef.current?.focus(), 0);
                  }}
                  className="inline-flex size-7 items-center justify-center rounded-full text-fg transition-colors hover:bg-hover sm:hidden"
                >
                  <Search size={15} strokeWidth={1.9} aria-hidden="true" />
                </button>
              </div>
            </div>
          }
        >
          {mineSearchOpen && (
            <WorkspaceSearchInput
              variant="mobile"
              inputRef={mineSearchInputRef}
              value={search}
              onChange={setSearch}
              placeholder="搜索我的专家"
              ariaLabel="移动端搜索我的专家"
              clearAriaLabel="清空移动端搜索"
            />
          )}

          {loadError && (
            <Notice
              tone="attention"
              title="目录同步异常"
              data-testid="experts-load-error"
              actions={[{ label: "重试", onClick: () => void loadCatalog() }]}
            >
              {loadError}
            </Notice>
          )}

          <MyExpertsView
            items={visibleMyExperts}
            currentAgentId={currentAgent.id}
            searchQuery={search}
            mineFilter={mineFilter}
            onMineFilterChange={setMineFilter}
            onClearSearch={() => setSearch("")}
            onBackToStore={backToHomeStore}
            onOpenDetail={openExpertDetail}
            onQuickChat={handleQuickChatExpert}
            onUpdateExpert={(exp) => void handleUpdateExpert(exp)}
            onOpenAiCreate={onAskInChat ? () => setAiAssistMode("create") : undefined}
            onOpenManualCreate={openCreatePrivateModal}
            isQuickChatReady={isExpertQuickChatReady}
            quickChatBtnClassName={QUICK_CHAT_BTN_CLASS}
            summoning={summoning}
            summoningTargetKey={summoningTargetKey}
            updating={updating}
            publishes={publishes}
            onPublishNew={() => openPublishModal()}
            onEditAndResubmit={(row) => openPublishModal({ revisionOf: row })}
          />
        </WorkspacePageShell>
        {sharedModalsElement}
      </>
    );
  }

  const showScenarioStrip = Boolean(
    auth && !trimmedQuery && visibleScenarios.length > 0,
  );
  const previewMyExperts = myExperts.slice(0, MAX_PREVIEW_AVATARS);
  const overflowMyExpertsCount = Math.max(0, myExperts.length - MAX_PREVIEW_AVATARS);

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
              <WorkspaceSearchInput
                value={search}
                onChange={setSearch}
                placeholder="搜索专家或专家团"
                ariaLabel="搜索专家或专家团"
              />
            )}

            {auth && renderAddMenu("home")}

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
          <WorkspaceSearchInput
            variant="mobile"
            value={search}
            onChange={setSearch}
            placeholder="搜索专家或专家团"
            ariaLabel="移动端搜索专家或专家团"
            clearAriaLabel="清空移动端搜索"
          />
        )}

        {!auth ? (
          <div className="flex flex-col gap-6">
            <div className="mx-auto mt-4 w-full max-w-md rounded-2xl border border-border bg-surface p-2">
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

            <section
              aria-label="精选专家预览"
              data-testid="experts-guest-preview"
              className="flex flex-col gap-3"
            >
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-section font-semibold text-fg">官方精选专家预览</h2>
                <span className="text-caption text-faint">登录后立即可用</span>
              </div>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 md:grid-cols-3 xl:grid-cols-4">
                {EXPERT_CATALOG.map((meta) => (
                  <article
                    key={meta.slug}
                    data-testid={`guest-expert-card-${meta.slug}`}
                    onClick={() => onRequireLogin?.()}
                    onKeyDown={(e) => {
                      if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) {
                        e.preventDefault();
                        onRequireLogin?.();
                      }
                    }}
                    className={cn(
                      "expert-store-card",
                      onRequireLogin && "cursor-pointer",
                    )}
                  >
                    <div className="flex flex-col gap-2.5">
                      <div className="flex items-start gap-3">
                        <ExpertAvatar
                          slug={meta.slug}
                          name={meta.displayName}
                          avatarUrl={meta.avatarUrl}
                          size={44}
                          shape="circle"
                        />
                        <div className="min-w-0 flex-1 pt-0.5">
                          <div className="flex items-center gap-1.5">
                            <span className="truncate text-section font-semibold text-fg">
                              {meta.displayName}
                            </span>
                            <span className="shrink-0 rounded-full bg-hover px-1.5 py-0.5 text-micro font-medium text-muted">
                              {meta.slug === "main" ? "默认" : "官方"}
                            </span>
                          </div>
                          <span className="mt-0.5 block truncate text-meta text-faint">
                            {meta.nickname}
                          </span>
                        </div>
                      </div>
                      <p className="line-clamp-2 text-meta leading-relaxed text-muted">
                        {meta.tagline}
                      </p>
                      <div className="flex flex-wrap gap-1.5">
                        {meta.capabilities.slice(0, 2).map((cap) => (
                          <span key={cap} className="expert-cap-tag">
                            {cap}
                          </span>
                        ))}
                      </div>
                    </div>
                  </article>
                ))}
              </div>
            </section>
          </div>
        ) : (
          <>
            {loadError && (
              <Notice
                tone="attention"
                title="目录同步异常"
                data-testid="experts-load-error"
                actions={[{ label: "重试", onClick: () => void loadCatalog() }]}
              >
                {loadError}
              </Notice>
            )}

            {searchError && (
              <Notice
                tone="attention"
                title="搜索同步异常"
                data-testid="experts-search-error"
                actions={[
                  {
                    label: "重试",
                    onClick: () => setSearchRetryNonce((n) => n + 1),
                  },
                ]}
              >
                {searchError}
              </Notice>
            )}

            {/* Top Independent Entry Card: 「我的专家」（与「我的技能 / 我的插件」1:1 对称） */}
            {!trimmedQuery && (
              <button
                type="button"
                data-testid="my-experts-entry-card"
                data-interactive="true"
                aria-label="打开我的专家"
                onClick={() => openMyExperts("all")}
                className="oc-skill-store-card group flex w-full items-center justify-between gap-3.5 px-4 py-3.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <span className="flex min-w-0 items-center gap-3.5">
                  <span
                    aria-hidden="true"
                    data-testid="my-experts-entry-icon"
                    className="oc-skill-mine-icon-box inline-flex size-11 shrink-0 items-center justify-center rounded-xl"
                  >
                    <UserCheck size={20} strokeWidth={1.8} />
                  </span>
                  <span className="flex min-w-0 flex-col gap-0.5">
                    <span className="flex items-center gap-2">
                      <span className="truncate text-title font-semibold leading-snug tracking-tight text-fg">
                        我的专家
                      </span>
                      {!loading && myExperts.length > 0 && (
                        <span
                          data-testid="my-experts-count"
                          className="inline-flex min-w-6 items-center justify-center rounded-full bg-hover px-2 py-0.5 text-caption font-medium tabular-nums text-muted"
                        >
                          {myExperts.length}
                        </span>
                      )}
                    </span>
                    <span className="truncate text-meta text-muted">
                      已安装和我创建的专家
                      {!publishes.loading && publishes.pendingCount > 0
                        ? ` · ${publishes.pendingCount} 个待审发布`
                        : !publishes.loading && publishes.items.length > 0
                          ? ` · ${publishes.items.length} 个社区发布`
                          : ""}
                    </span>
                  </span>
                </span>

                <span className="flex shrink-0 items-center gap-2">
                  {!loading && mineNeedsAuthCount > 0 && (
                    <span
                      data-testid="my-experts-auth-count"
                      className="hidden items-center rounded-full bg-warning-soft px-2 py-0.5 text-caption font-medium tabular-nums text-warning sm:inline-flex"
                    >
                      {mineNeedsAuthCount} 待授权
                    </span>
                  )}
                  {!loading && mineUpdateCount > 0 && (
                    <span
                      data-testid="my-experts-update-count"
                      className="hidden items-center gap-0.5 rounded-full bg-accent-soft px-2 py-0.5 text-caption font-medium tabular-nums text-accent sm:inline-flex"
                    >
                      <ArrowUpCircle size={11} aria-hidden="true" />
                      <span>{mineUpdateCount} 可更新</span>
                    </span>
                  )}
                  {!publishes.loading && publishes.pendingCount > 0 && (
                    <span
                      data-testid="my-experts-publish-badge"
                      title={`${publishes.pendingCount} 个待审核`}
                      className="inline-flex min-w-[1.25rem] items-center justify-center rounded-full bg-accent-soft px-2 py-0.5 text-caption font-medium tabular-nums text-accent"
                    >
                      {publishes.pendingCount}
                      <span className="hidden sm:inline">{" 待审"}</span>
                    </span>
                  )}
                  {!loading && previewMyExperts.length > 0 && (
                    <span
                      data-testid="experts-installed-strip"
                      className="hidden items-center -space-x-1.5 sm:flex"
                      aria-hidden="true"
                    >
                      {previewMyExperts.map((item) => (
                        <ExpertAvatar
                          key={item.slug}
                          slug={item.slug}
                          name={item.name}
                          avatarUrl={item.avatarUrl}
                          fallbackEmoji={item.avatarEmoji}
                          size={28}
                          shape="circle"
                          className="ring-2 ring-surface"
                        />
                      ))}
                      {overflowMyExpertsCount > 0 && (
                        <span className="relative z-[1] flex size-7 items-center justify-center rounded-full bg-hover text-caption font-semibold text-muted ring-2 ring-surface">
                          +{overflowMyExpertsCount}
                        </span>
                      )}
                    </span>
                  )}
                  <ChevronRight
                    size={17}
                    strokeWidth={1.85}
                    aria-hidden="true"
                    className="text-faint transition-transform group-hover:translate-x-0.5 group-hover:text-fg"
                  />
                </span>
              </button>
            )}

            {/* Top Scenario Collections horizontal strip */}
            {showScenarioStrip && (
              <section
                aria-label="精选场景合集"
                data-testid="expert-scenarios-strip"
                className="expert-scenarios-shell relative"
              >
                <div
                  className="expert-scenarios-track"
                  onScroll={(e) => {
                    const el = e.currentTarget;
                    if (el.scrollWidth <= el.clientWidth) return;
                    setScenariosAtEnd(el.scrollLeft + el.clientWidth >= el.scrollWidth - 8);
                  }}
                >
                  {visibleScenarios.map((scene) => (
                    <article
                      key={scene.id}
                      data-testid={`expert-scenario-${scene.id}`}
                      className={cn(
                        "expert-scene-card w-[82vw] min-w-[240px] max-w-[300px] sm:w-[296px] sm:max-w-[296px] lg:w-auto lg:min-w-[244px] lg:max-w-none",
                        scene.themeClass,
                      )}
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
                          const team = isTeamRef
                            ? availableTeamsById.get(itemRef.slice(5))
                            : undefined;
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
                                fallbackEmoji={expertItem?.avatarEmoji}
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
                {visibleScenarios.length > 1 && (
                  <div
                    aria-hidden="true"
                    data-testid="expert-scenarios-fade"
                    className={cn(
                      "expert-scenarios-fade pointer-events-none transition-opacity duration-150 lg:hidden",
                      scenariosAtEnd ? "opacity-0" : "opacity-100",
                    )}
                  />
                )}
              </section>
            )}

            {/* Mid-section mode switch + dynamic category pills */}
            <section className="flex flex-col gap-3">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div
                  role="tablist"
                  aria-label="专家视图切换"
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
                    onClick={() => setMode("teams")}
                    className="expert-mode-tab"
                  >
                    专家团
                  </button>
                </div>

                {(loading || searchingBackend) && (
                  <span className="text-caption text-faint">
                    {searchingBackend ? "正在检索社区专家…" : "正在同步最新专家目录…"}
                  </span>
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
                <div className="flex flex-col gap-4">
                  <section
                    aria-label="专家列表"
                    data-testid="experts-grid"
                    className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 sm:gap-3.5 md:grid-cols-3 xl:grid-cols-4"
                  >
                    {filteredExperts.map((item) => {
                      const isActive = item.slug === currentAgent.id;
                      const canQuickChat = isExpertQuickChatReady(item);
                      const isSummoningThis =
                        summoning && summoningTargetKey === `expert:${item.slug}`;
                      const quickChatLabel = isActive ? "继续对话" : "对话";
                      const identityBadge = item.isDefault
                        ? { label: "默认", className: "bg-accent-soft text-accent" }
                        : item.source === "private"
                          ? { label: "私用", className: "bg-hover text-muted" }
                          : item.preset
                            ? { label: "官方", className: "bg-hover text-muted" }
                            : item.installed
                              ? { label: "已安装", className: "bg-hover text-fg" }
                              : { label: "社区", className: "bg-hover text-faint" };
                      return (
                        <article
                          key={item.slug}
                          data-testid={`expert-card-${item.slug}`}
                          data-expert-card="true"
                          onClick={() => openExpertDetail(item.slug)}
                          onKeyDown={(e) => {
                            if (
                              e.target === e.currentTarget &&
                              (e.key === "Enter" || e.key === " ")
                            ) {
                              e.preventDefault();
                              openExpertDetail(item.slug);
                            }
                          }}
                          className="expert-store-card cursor-pointer"
                        >
                          <div className="expert-card-top">
                            <div className="expert-card-avatar">
                              <ExpertAvatar
                                slug={item.slug}
                                name={item.name}
                                avatarUrl={item.avatarUrl}
                                fallbackEmoji={item.avatarEmoji}
                                size={48}
                                shape="circle"
                              />
                            </div>
                            <div className="expert-card-heading min-w-0 pt-0.5">
                              <div className="flex items-center gap-1.5">
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    openExpertDetail(item.slug);
                                  }}
                                  className="expert-card-title-btn line-clamp-2 text-left text-section font-semibold leading-snug text-fg outline-none focus-visible:underline"
                                >
                                  {item.name}
                                </button>
                              </div>
                              <div className="mt-0.5 flex flex-wrap items-center gap-1.5">
                                <span className="truncate text-meta text-faint">
                                  {item.nickname}
                                </span>
                                <span
                                  data-testid={`expert-identity-badge-${item.slug}`}
                                  className={cn(
                                    "shrink-0 rounded-full px-1.5 py-0.5 text-micro font-medium",
                                    identityBadge.className,
                                  )}
                                >
                                  {identityBadge.label}
                                </span>
                                {isActive && (
                                  <span className="shrink-0 rounded-full bg-accent-soft px-1.5 py-0.5 text-micro font-medium text-accent">
                                    当前
                                  </span>
                                )}
                                {item.hasUpdate && (
                                  <span className="shrink-0 rounded-full bg-accent-soft px-1.5 py-0.5 text-micro font-medium text-accent">
                                    可更新
                                  </span>
                                )}
                              </div>
                            </div>

                            <p className="expert-card-desc line-clamp-2 text-meta leading-relaxed text-muted">
                              {item.tagline || item.description}
                            </p>
                          </div>

                          <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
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
                              {!item.preset &&
                                !item.isDefault &&
                                item.source !== "private" &&
                                (typeof item.installCount === "number" && item.installCount > 0 ? (
                                  <span className="text-micro text-faint">
                                    {formatInstallCount(item.installCount)} 安装
                                  </span>
                                ) : typeof item.users30d === "number" && item.users30d > 0 ? (
                                  <span className="text-micro text-faint">
                                    近 30 日 {item.users30d} 人
                                  </span>
                                ) : null)}
                            </div>
                            {canQuickChat && (
                              <button
                                type="button"
                                disabled={summoning}
                                data-active={isActive ? "true" : undefined}
                                data-loading={isSummoningThis ? "true" : undefined}
                                data-testid={`expert-quick-chat-${item.slug}`}
                                aria-label={`${quickChatLabel}：${item.name}`}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  handleQuickChatExpert(item.slug);
                                }}
                                className={QUICK_CHAT_BTN_CLASS}
                              >
                                {isSummoningThis ? (
                                  <Spinner size={12} />
                                ) : (
                                  <MessageSquare size={12} strokeWidth={2} aria-hidden="true" />
                                )}
                                <span>{isSummoningThis ? "召唤中…" : quickChatLabel}</span>
                              </button>
                            )}
                          </div>
                        </article>
                      );
                    })}
                  </section>

                  {activeMarketHasMore && (
                    <div className="flex justify-center pt-1">
                      <Button
                        variant="secondary"
                        size="sm"
                        loading={loadingMore}
                        data-testid="experts-load-more"
                        onClick={() => void handleLoadMore()}
                      >
                        {loadingMore ? "加载中…" : "加载更多社区专家"}
                      </Button>
                    </div>
                  )}
                </div>
              ) : (
                <div className="rounded-2xl border border-border bg-surface p-2">
                  <EmptyState
                    icon={Sparkles}
                    title="未找到匹配的专家"
                    hint="可以换个关键词、清空分类筛选，或点击「新建私用专家」定制专属专家。"
                    action={
                      <Button
                        variant="secondary"
                        size="sm"
                        onClick={() => {
                          setSearch("");
                          setSelectedCategory("all");
                        }}
                      >
                        重置筛选
                      </Button>
                    }
                  />
                </div>
              )
            ) : filteredTeams.length > 0 ? (
              <ExpertTeamsGrid
                teams={filteredTeams}
                expertsBySlug={expertsBySlug}
                summoning={summoning}
                summoningTargetKey={summoningTargetKey}
                canQuickChat={(team) => isTeamQuickChatReady(team, expertsBySlug)}
                onOpenTeamDetail={openTeamDetail}
                onQuickChatTeam={handleQuickChatTeam}
                quickChatBtnClassName={QUICK_CHAT_BTN_CLASS}
              />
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
      {sharedModalsElement}
    </>
  );
}
