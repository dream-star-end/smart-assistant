import {
  AlertTriangle,
  Archive,
  ArrowUpCircle,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  CircleHelp,
  FilePlus2,
  Layers,
  LogIn,
  MessageSquarePlus,
  Play,
  Plus,
  Search,
  SearchX,
  Sparkles,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, apiErrorMessage } from "../../lib/api";
import { CHAT_CREATE_TEMPLATES } from "../../lib/chatCreateTemplates";
import { PRODUCT_CAPABILITIES, type ProductFeatureId } from "../../lib/productCapabilities";
import {
  SKILL_STORE_CATEGORIES,
  getSkillFeaturedWeight,
  marketplaceCardToMetaInput,
  resolveSkillCatalogMeta,
  type SkillMetaInput,
  type SkillStoreCategory,
} from "../../lib/skillCatalogMeta";
import { ratesFromPublicModel, type ModelRates } from "../../lib/skillRunCost";
import type {
  AuthSession,
  MarketplaceCard,
  MarketplaceInstalled,
  MarketplaceMyAgent,
  MarketplaceMyPublish,
  SkillSummary,
} from "../../lib/types";
import { cn } from "../../lib/utils";
import { normalizeAgentScope } from "../AgentScopePicker";
import { LazyBoundary } from "../ChunkErrorBoundary";
import {
  notifySkillsCatalogChanged,
  syncContainerHubSkills,
} from "../composer/composerSkillsHelper";
import {
  CommunityPublishModal,
  MyPublishesSection,
  useScopedPublishes,
  type PublishSkillPreset,
} from "../publish";
import {
  Alert,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  EmptyState,
  IconButton,
  Spinner,
  Switch,
  Tooltip,
  WorkspacePageShell,
  useConfirm,
  useToast,
} from "../ui";
import {
  SkillAppIcon,
  SkillDetailModal,
  buildInstallRiskConfirmOptions,
  evaluateSkillInstallSafety,
  resolveMarketplaceSkillLifecycle,
  type MarketplaceDetailWithPrecheck,
} from "./SkillDetailModal";
import { SkillEditor, type WorkbenchTab } from "./SkillEditor";
import { SKILL_RUN_MODEL } from "./SkillOptPanel";
import { CreateSkillModal } from "./SkillsPanel";
import { skillDisplayTitle } from "./skillDisplay";

const ContextArchiveDrawer = lazy(() =>
  import("./ContextArchiveDrawer").then((m) => ({ default: m.ContextArchiveDrawer })),
);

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

type SkillsSubView = "home" | "mine";
type MineFilter = "all" | "created" | "hub" | "disabled" | "published";

interface StoreSkillItem {
  id: string;
  slug: string;
  displayName: string;
  summary: string;
  category: SkillStoreCategory;
  tags: string[];
  version?: string;
  metaInput: SkillMetaInput;
  localSkill: SkillSummary | null;
  marketplaceCard: MarketplaceCard | null;
  installedRecord: MarketplaceInstalled | null;
  installed: boolean;
  enabled: boolean;
  writable: boolean;
  isHub: boolean;
  isMine: boolean;
  hasUpdate: boolean;
  latestVersion: string | null;
  latestVersionId: string | null;
  listingState: string;
  isRevoked: boolean;
  isUnlisted: boolean;
  isRemovedFromStore: boolean;
  featuredScore: number;
}

function buildUnifiedCatalog(
  localSkills: readonly SkillSummary[],
  marketplaceCards: readonly MarketplaceCard[],
  installedList: readonly MarketplaceInstalled[],
  optimisticInstalled: Readonly<Record<string, boolean>>,
  optimisticEnabled: Readonly<Record<string, boolean>>,
): StoreSkillItem[] {
  const installedMap = new Map<string, MarketplaceInstalled>();
  for (const inst of installedList) {
    if (inst.kind === "skill" || inst.artifactKind === "skill") {
      installedMap.set(inst.slug.toLowerCase(), inst);
    }
  }

  const marketMap = new Map<string, MarketplaceCard>();
  for (const card of marketplaceCards) {
    if (card.kind === "skill" || card.artifactKind === "skill") {
      marketMap.set(card.slug.toLowerCase(), card);
    }
  }

  const merged = new Map<string, StoreSkillItem>();

  // 1. 先合并本地可用技能（含自建、平台与已安装 hub 技能）
  for (const sk of localSkills) {
    const key = sk.name.toLowerCase();
    const card = marketMap.get(key) ?? null;
    const inst = installedMap.get(key) ?? null;
    const isHub = sk.layer === "hub" || Boolean(inst);
    const metaInput: SkillMetaInput = {
      slug: card?.slug ?? sk.name,
      name: sk.name,
      description: sk.description ?? card?.description,
      tags: Array.from(new Set([...(sk.tags ?? []), ...(card?.tags ?? [])])),
      category: card?.category ?? null,
      useCases: card?.useCases ?? null,
    };
    const meta = resolveSkillCatalogMeta(metaInput);
    const display = skillDisplayTitle(sk);
    const displayName = meta.matchedCatalog
      ? meta.displayName
      : card?.name || display.title || sk.name;
    const summary =
      (sk.description && !meta.matchedCatalog ? display.rest || sk.description : null) ||
      (card?.description && !meta.matchedCatalog ? card.description : null) ||
      meta.summary ||
      sk.description ||
      "";
    const baseInstalled = optimisticInstalled[key] ?? true;
    const baseEnabled =
      optimisticEnabled[key] ?? (baseInstalled && normalizeAgentScope(sk.agentIds).length > 0);
    const lifecycle = resolveMarketplaceSkillLifecycle(inst);

    merged.set(key, {
      id: key,
      slug: sk.name,
      displayName,
      summary,
      category: meta.category,
      tags: metaInput.tags ?? [],
      version: inst?.version ?? sk.version,
      metaInput,
      localSkill: sk,
      marketplaceCard: card,
      installedRecord: inst,
      installed: baseInstalled,
      enabled: baseEnabled,
      writable: sk.writable === true,
      isHub,
      isMine: true,
      hasUpdate: baseInstalled && lifecycle.hasUpdate,
      latestVersion: lifecycle.latestVersion,
      latestVersionId: lifecycle.latestVersionId,
      listingState: lifecycle.listingState,
      isRevoked: baseInstalled && lifecycle.isRevoked,
      isUnlisted: baseInstalled && lifecycle.isUnlisted,
      isRemovedFromStore: baseInstalled && lifecycle.isRemovedFromStore,
      featuredScore: getSkillFeaturedWeight({
        ...metaInput,
        featuredRank: card?.featuredRank,
        useCount30d: sk.useCount30d ?? card?.usage30d,
        users30d: card?.users30d,
        installCount: card?.installCount,
        official: card?.official,
      }),
    });
  }

  // 2. 补充社区市场中尚未在本地列表出现的技能（自动去重）
  for (const card of marketplaceCards) {
    if (card.kind !== "skill" && card.artifactKind !== "skill") continue;
    const key = card.slug.toLowerCase();
    if (merged.has(key)) continue;
    const inst = installedMap.get(key) ?? null;
    const metaInput = marketplaceCardToMetaInput(card);
    const meta = resolveSkillCatalogMeta(metaInput);
    const installed = optimisticInstalled[key] ?? Boolean(inst);
    const enabled =
      optimisticEnabled[key] ?? (installed && normalizeAgentScope(inst?.agentIds).length > 0);
    const lifecycle = resolveMarketplaceSkillLifecycle(inst);

    merged.set(key, {
      id: key,
      slug: card.slug,
      displayName: card.name || meta.displayName,
      summary: card.description || meta.summary,
      category: meta.category,
      tags: card.tags ?? [],
      version: inst?.version,
      metaInput,
      localSkill: null,
      marketplaceCard: card,
      installedRecord: inst,
      installed,
      enabled,
      writable: false,
      isHub: true,
      isMine: installed,
      hasUpdate: installed && lifecycle.hasUpdate,
      latestVersion: lifecycle.latestVersion,
      latestVersionId: lifecycle.latestVersionId,
      listingState: lifecycle.listingState,
      isRevoked: installed && lifecycle.isRevoked,
      isUnlisted: installed && lifecycle.isUnlisted,
      isRemovedFromStore: installed && lifecycle.isRemovedFromStore,
      featuredScore: getSkillFeaturedWeight({
        ...metaInput,
        featuredRank: card.featuredRank,
        useCount30d: card.usage30d,
        users30d: card.users30d,
        installCount: card.installCount,
        official: card.official,
      }),
    });
  }

  // 3. 补充已安装但已下架/撤销（不在推荐流或本地目录中）的市场技能，确保用户在「我的技能」中可见警示并卸载
  for (const inst of installedMap.values()) {
    const key = inst.slug.toLowerCase();
    if (merged.has(key)) continue;
    const metaInput: SkillMetaInput = {
      slug: inst.slug,
      name: inst.name || inst.slug,
      description: "",
      tags: [],
    };
    const meta = resolveSkillCatalogMeta(metaInput);
    const installed = optimisticInstalled[key] ?? true;
    const enabled =
      optimisticEnabled[key] ?? (installed && normalizeAgentScope(inst.agentIds).length > 0);
    const lifecycle = resolveMarketplaceSkillLifecycle(inst);

    merged.set(key, {
      id: key,
      slug: inst.slug,
      displayName: inst.name || meta.displayName || inst.slug,
      summary: lifecycle.isRevoked
        ? "该市场技能已被管理员撤销，建议立即卸载。"
        : lifecycle.isUnlisted
          ? "该市场技能已被作者下架，不再提供更新。"
          : meta.summary,
      category: meta.category,
      tags: [],
      version: inst.version,
      metaInput,
      localSkill: null,
      marketplaceCard: null,
      installedRecord: inst,
      installed,
      enabled,
      writable: false,
      isHub: true,
      isMine: installed,
      hasUpdate: installed && lifecycle.hasUpdate,
      latestVersion: lifecycle.latestVersion,
      latestVersionId: lifecycle.latestVersionId,
      listingState: lifecycle.listingState,
      isRevoked: installed && lifecycle.isRevoked,
      isUnlisted: installed && lifecycle.isUnlisted,
      isRemovedFromStore: installed && lifecycle.isRemovedFromStore,
      featuredScore: getSkillFeaturedWeight(metaInput),
    });
  }

  return [...merged.values()].sort(
    (a, b) => b.featuredScore - a.featuredScore || a.displayName.localeCompare(b.displayName, "zh-CN"),
  );
}

/** 构造传入 SkillDetailModal 的标准 SkillSummary（兼容社区未安装技能）。 */
function toDetailSkillSummary(item: StoreSkillItem): SkillSummary {
  if (item.localSkill) {
    return item.localSkill;
  }
  return {
    name: item.slug,
    description: item.summary,
    version: item.version,
    tags: item.tags,
    layer: item.isHub ? "hub" : "shared",
    writable: item.writable,
    agentIds:
      item.installedRecord?.agentIds !== undefined
        ? item.installedRecord.agentIds
        : item.enabled
          ? ["main"]
          : [],
  };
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
  const toast = useToast();
  const [confirmDialog, confirmDialogEl] = useConfirm();

  const [subView, setSubView] = useState<SkillsSubView>("home");
  const [mineFilter, setMineFilter] = useState<MineFilter>("all");
  const [search, setSearch] = useState("");
  const [mineSearchOpen, setMineSearchOpen] = useState(false);
  const [activeCategory, setActiveCategory] = useState<"all" | SkillStoreCategory>("all");

  const [localSkills, setLocalSkills] = useState<SkillSummary[]>([]);
  const [marketplaceCards, setMarketplaceCards] = useState<MarketplaceCard[]>([]);
  const [searchedMarketCards, setSearchedMarketCards] = useState<MarketplaceCard[]>([]);
  const [searchingMarket, setSearchingMarket] = useState(false);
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

  // 弹层与工作台状态
  const [selectedItemId, setSelectedItemId] = useState<string | null>(null);
  const [editorTarget, setEditorTarget] = useState<{
    skillName: string;
    displayTitle: string;
    writable: boolean;
    tab: WorkbenchTab;
  } | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [archiveOpen, setArchiveOpen] = useState(false);
  const [publishOpen, setPublishOpen] = useState(false);
  const [publishPreset, setPublishPreset] = useState<PublishSkillPreset | null>(null);
  const [publishRevision, setPublishRevision] = useState<MarketplaceMyPublish | null>(null);
  const [readyGuidance, setReadyGuidance] = useState<{
    slug: string;
    displayName: string;
    kind: "installed" | "created";
  } | null>(null);

  const publishes = useScopedPublishes(auth, "skill");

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

  const mineSearchInputRef = useRef<HTMLInputElement | null>(null);
  const searchSeqRef = useRef(0);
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
      .catch(() => {});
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
        ? api.searchMarketplace(auth, "", "skill", 60).catch(() => ({ results: [] as MarketplaceCard[], method: "all" as const }))
        : Promise.resolve({ results: [] as MarketplaceCard[], method: "all" as const });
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
            : [{ id: "main", slug: "main", name: "全能助手", description: "", installed: true, isDefault: true }],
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

  // 商店搜索：250ms 防抖请求服务端全量市场检索（突破首屏 Top 60 限制），请求序号防乱序回写
  useEffect(() => {
    const q = search.trim();
    if (!auth || subView !== "home" || !q || typeof api.searchMarketplace !== "function") {
      searchSeqRef.current += 1;
      setSearchedMarketCards([]);
      setSearchingMarket(false);
      return;
    }
    const seq = ++searchSeqRef.current;
    setSearchingMarket(true);
    const timer = setTimeout(() => {
      void api
        .searchMarketplace(auth, q, "skill", 60)
        .then((res) => {
          if (searchSeqRef.current !== seq) return;
          setSearchedMarketCards(res.results ?? []);
        })
        .catch(() => {
          if (searchSeqRef.current !== seq) return;
          setSearchedMarketCards([]);
        })
        .finally(() => {
          if (searchSeqRef.current === seq) setSearchingMarket(false);
        });
    }, 250);
    return () => {
      clearTimeout(timer);
    };
  }, [auth, search, subView]);

  const refreshData = useCallback(() => {
    setReloadTick((n) => n + 1);
  }, []);

  const effectiveMarketplaceCards = useMemo(() => {
    if (!search.trim() || subView !== "home" || searchedMarketCards.length === 0) {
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
  }, [marketplaceCards, searchedMarketCards, search, subView]);

  const serverMatchedSlugs = useMemo(() => {
    const set = new Set<string>();
    if (subView === "home" && search.trim()) {
      for (const card of searchedMarketCards) {
        set.add(card.slug.toLowerCase());
      }
    }
    return set;
  }, [searchedMarketCards, search, subView]);

  const allItems = useMemo(
    () =>
      buildUnifiedCatalog(
        localSkills,
        effectiveMarketplaceCards,
        installedList,
        optimisticInstalled,
        optimisticEnabled,
      ),
    [localSkills, effectiveMarketplaceCards, installedList, optimisticInstalled, optimisticEnabled],
  );

  // 「我的技能」列表：所有本地技能 + 用户已安装的社区技能（自建优先、近期使用靠前，避免自建技能按市场热度沉底）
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
        b.featuredScore - a.featuredScore ||
        a.displayName.localeCompare(b.displayName, "zh-CN")
      );
    });
  }, [allItems]);

  const mineUpdateCount = useMemo(
    () => myItems.filter((item) => item.hasUpdate).length,
    [myItems],
  );
  const mineWarningCount = useMemo(
    () => myItems.filter((item) => item.isRemovedFromStore).length,
    [myItems],
  );

  // 商店展示列表：严格过滤为市场公开技能（剔除用户本地私有技能与已下架/已撤销条目，后者仅保留在「我的技能」中管理）
  const storeItems = useMemo(
    () => allItems.filter((item) => item.marketplaceCard !== null && !item.isRemovedFromStore),
    [allItems],
  );

  // 动态分类胶囊（隐藏空类目）
  const availableCategories = useMemo(() => {
    const counts = new Map<SkillStoreCategory, number>();
    for (const item of storeItems) {
      counts.set(item.category, (counts.get(item.category) ?? 0) + 1);
    }
    return SKILL_STORE_CATEGORIES.filter((cat) => (counts.get(cat) ?? 0) > 0);
  }, [storeItems]);

  const effectiveCategory = useMemo(
    () => (activeCategory === "all" || availableCategories.includes(activeCategory) ? activeCategory : "all"),
    [activeCategory, availableCategories],
  );

  const normalizedQuery = search.trim().toLowerCase();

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

  // 监听精选横滑区尺寸与条目变化，实时更新左右翻页箭头与边缘渐隐遮罩显隐状态
  useEffect(() => {
    if (subView !== "home" || loading || featuredItems.length === 0) {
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
  }, [featuredItems.length, subView, loading, updateFeaturedScrollState]);

  // 「推荐」区块过滤列表
  const recommendedItems = useMemo(
    () =>
      storeItems.filter((item) => {
        if (effectiveCategory !== "all" && item.category !== effectiveCategory) return false;
        return matchesSearch(item);
      }),
    [storeItems, effectiveCategory, matchesSearch],
  );

  // 「我的技能」过滤列表
  const visibleMyItems = useMemo(
    () =>
      myItems.filter((item) => {
        if (mineFilter === "created" && !(!item.isHub && item.writable)) return false;
        if (mineFilter === "hub" && !item.isHub) return false;
        if (mineFilter === "disabled" && item.enabled) return false;
        return matchesSearch(item);
      }),
    [myItems, mineFilter, matchesSearch],
  );

  const selectedItem = useMemo(
    () => (selectedItemId ? allItems.find((i) => i.id === selectedItemId) ?? null : null),
    [allItems, selectedItemId],
  );

  const trySkillInChat = useCallback(
    (slug: string, displayName: string) => {
      if (!onAskInChat) return;
      onAskInChat(`请使用技能「${displayName}」（/${slug}）帮我处理接下来的任务：`);
    },
    [onAskInChat],
  );

  /**
   * 安装社区技能（默认装给主助手）：
   * - 纯文本无风险技能保持一键静默直装；
   * - 命中安全预检风险或包含 scripts/ 可执行脚本时弹出轻量中文确认框，确认后再安装；
   * - 安装后强制同步容器 `hub` 目录并通知对话 Composer 刷新 `/` 与 `+` 菜单，同时给出「去对话里试试」引导。
   */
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
        setReadyGuidance({ slug: item.slug, displayName: item.displayName, kind: "installed" });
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
        toast(apiErrorMessage(e, "安装技能失败"), "error");
        return false;
      } finally {
        markBusy(key, false);
      }
    },
    [auth, busySlugs, confirmDialog, markBusy, toast, refreshData, onAskInChat, trySkillInChat],
  );

  /** 卸载市场技能（带明确确认 + 强制触发容器 hub 磁盘同步清理 + 刷新列表与对话菜单）。 */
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
        toast(apiErrorMessage(e, "卸载失败"), "error");
        return false;
      } finally {
        markBusy(key, false);
      }
    },
    [auth, busySlugs, confirmDialog, markBusy, toast, refreshData],
  );

  /** 一键升级已安装市场技能（安全预检 + 保留手动适用专家配置 + 同步容器 hub）。 */
  const upgradeMarketplaceSkill = useCallback(
    async (item: StoreSkillItem): Promise<boolean> => {
      if (!auth) return false;
      const key = item.id;
      if (busySlugs.has(key)) return false;
      markBusy(key, true);
      try {
        const detail =
          typeof api.getMarketplaceDetail === "function"
            ? ((await api.getMarketplaceDetail(auth, item.slug).catch(() => null)) as MarketplaceDetailWithPrecheck | null)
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
        const currentScope = normalizeAgentScope(item.installedRecord?.agentIds ?? item.localSkill?.agentIds);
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
        toast(apiErrorMessage(e, "更新技能失败"), "error");
        return false;
      } finally {
        markBusy(key, false);
      }
    },
    [auth, busySlugs, confirmDialog, markBusy, toast, refreshData],
  );

  /** 一键启停技能（仅自建可写技能走真停用/启用；市场技能明确区分卸载）。 */
  const toggleSkillEnabled = useCallback(
    async (item: StoreSkillItem, nextChecked: boolean): Promise<boolean> => {
      if (!auth) return false;
      const key = item.id;
      if (busySlugs.has(key)) return false;

      // 未安装社区技能 → 静默一键安装
      if (!item.installed && item.marketplaceCard) {
        if (!nextChecked) return false;
        return installMarketplaceSkill(item);
      }

      // 本地可写技能 → 直接 PUT agentIds（真正停用/启用）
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
          toast(apiErrorMessage(e, nextChecked ? "启用失败" : "停用失败"), "error");
          return false;
        } finally {
          markBusy(key, false);
        }
      }

      // 市场已安装技能 → 明确走卸载确认闭环，重新开启走安装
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

  /** 首页卡片右侧 `+` / `✓` 快捷按钮动作（零弹窗直装/启用）。 */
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
      setSelectedItemId(item.id);
    },
    [installMarketplaceSkill, toggleSkillEnabled],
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
        toast(apiErrorMessage(e, "删除失败"), "error");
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
        toast(apiErrorMessage(e, "归档失败"), "error");
      }
    },
    [auth, toast, refreshData],
  );

  const renderReadyGuidanceBanner = () => {
    if (!readyGuidance) return null;
    const { slug, displayName, kind } = readyGuidance;
    return (
      <Alert
        tone="info"
        density="compact"
        data-testid="skill-ready-guidance-banner"
        onDismiss={() => setReadyGuidance(null)}
        action={
          <div className="flex flex-wrap items-center gap-1.5">
            {onAskInChat && (
              <Button
                size="sm"
                variant="primary"
                data-testid="skill-ready-try-in-chat-btn"
                onClick={() => {
                  trySkillInChat(slug, displayName);
                  setReadyGuidance(null);
                }}
              >
                <Play size={12} strokeWidth={2.2} className="fill-current" aria-hidden="true" />
                <span>去对话里试试</span>
              </Button>
            )}
            <Button
              size="sm"
              variant="secondary"
              onClick={() => {
                setSelectedItemId(slug.toLowerCase());
                setReadyGuidance(null);
              }}
            >
              查看详情
            </Button>
          </div>
        }
      >
        <div className="space-y-0.5">
          <div className="font-medium">
            {kind === "created"
              ? `新技能「${displayName}」已创建并启用`
              : `技能「${displayName}」已安装并启用`}
          </div>
          <p className="text-caption opacity-90">
            对话中会自动触发，在聊天框键入 <code className="font-mono">/{slug}</code> 或点击「+」菜单也可手动指定使用。
          </p>
        </div>
      </Alert>
    );
  };

  const renderManageMenu = (trigger: "home" | "mine") => (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        {trigger === "home" ? (
          <Button
            variant="primary"
            size="sm"
            data-testid="skills-create-manage-trigger"
            className="shrink-0 gap-1 rounded-xl"
          >
            <span>新建</span>
            <ChevronDown size={13} strokeWidth={2} aria-hidden="true" />
          </Button>
        ) : (
          <button
            type="button"
            data-testid="my-skills-manage-trigger"
            className="inline-flex h-7 items-center gap-1 rounded-full px-2.5 text-body font-medium text-fg transition-colors hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <span>管理</span>
          </button>
        )}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-[13.5rem]">
        {onAskInChat && (
          <DropdownMenuItem onSelect={() => onAskInChat(CHAT_CREATE_TEMPLATES.skill)}>
            <MessageSquarePlus size={14} aria-hidden="true" />
            <span>对话引导创建</span>
          </DropdownMenuItem>
        )}
        <DropdownMenuItem onSelect={() => setCreateOpen(true)}>
          <FilePlus2 size={14} aria-hidden="true" />
          <span>从零新建技能</span>
        </DropdownMenuItem>
        <DropdownMenuItem
          data-testid="skills-menu-publish-community"
          onSelect={openPublishNew}
        >
          <Upload size={14} aria-hidden="true" />
          <span>发布技能到社区</span>
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={() => setArchiveOpen(true)}>
          <Archive size={14} aria-hidden="true" />
          <span>已归档技能</span>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );

  const renderQuickActionBtn = (item: StoreSkillItem) => {
    const busy = busySlugs.has(item.id);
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
        title={active ? "已启用 · 点击查看详情" : !item.installed ? "一键安装" : "一键启用"}
        onClick={(e) => {
          e.stopPropagation();
          handleQuickAction(item);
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

  // ── 视图 2：「我的技能」二级视图（1:1 对标参考图 2） ─────────────────────────
  if (auth && subView === "mine") {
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
        headerLeft={
          <div className="flex min-w-0 items-center gap-2.5">
            <button
              type="button"
              onClick={() => {
                setSubView("home");
                setMineFilter("all");
                setMineSearchOpen(false);
                setSearch("");
              }}
              aria-label="返回技能商店"
              className="oc-skill-circle-btn size-8"
            >
              <ChevronLeft size={17} strokeWidth={2} aria-hidden="true" />
            </button>
            <h1 className="truncate text-title font-semibold tracking-tight text-fg">我的技能</h1>
            <span className="inline-flex items-center rounded-full bg-hover px-2 py-0.5 text-caption font-medium tabular-nums text-muted">
              {myItems.length}
            </span>
          </div>
        }
        headerRight={
          <div className="flex items-center gap-2">
            {/* 桌面端搜索框 */}
            <div className="relative hidden w-48 sm:block md:w-56">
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
                placeholder="搜索我的技能"
                aria-label="搜索我的技能"
                className="h-8 w-full rounded-full border border-border bg-surface pl-8 pr-7 text-body text-fg outline-none transition-colors placeholder:text-faint hover:border-border-strong focus:border-border-strong focus-visible:ring-2 focus-visible:ring-ring"
              />
              {search && (
                <button
                  type="button"
                  aria-label="清空搜索"
                  onClick={() => setSearch("")}
                  className="absolute right-2 top-1/2 flex size-5 -translate-y-1/2 items-center justify-center rounded-full text-faint hover:bg-hover hover:text-fg"
                >
                  <X size={12} aria-hidden="true" />
                </button>
              )}
            </div>

            {/* 参考图 2 顶栏右侧「管理 | 搜索」圆润胶囊 */}
            <div className="oc-skill-pill-bar">
              {renderManageMenu("mine")}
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
        {confirmDialogEl}

        {/* 移动端可展开搜索条 */}
        {mineSearchOpen && (
          <div className="relative sm:hidden">
            <Search
              size={15}
              strokeWidth={1.75}
              aria-hidden="true"
              className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 text-faint"
            />
            <input
              ref={mineSearchInputRef}
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="搜索我的技能"
              aria-label="移动端搜索我的技能"
              className="h-11 w-full rounded-2xl border border-border bg-surface pl-10 pr-9 text-base text-fg outline-none placeholder:text-faint focus:border-border-strong focus-visible:ring-2 focus-visible:ring-ring"
            />
            {search && (
              <button
                type="button"
                aria-label="清空搜索"
                onClick={() => setSearch("")}
                className="absolute right-2.5 top-1/2 flex size-7 -translate-y-1/2 items-center justify-center rounded-lg text-faint hover:bg-hover hover:text-fg"
              >
                <X size={14} aria-hidden="true" />
              </button>
            )}
          </div>
        )}

        {renderReadyGuidanceBanner()}

        <fieldset
          aria-label="我的技能筛选"
          data-testid="my-skills-filter-pills"
          className="no-scrollbar m-0 flex min-w-0 items-center gap-1.5 overflow-x-auto border-0 p-0 pb-0.5"
        >
          {(
            [
              { id: "all", label: "全部" },
              { id: "created", label: "我创建的" },
              { id: "hub", label: "市场安装" },
              { id: "disabled", label: "已停用" },
              { id: "published", label: "我发布的" },
            ] as const
          ).map((pill) => {
            const active = mineFilter === pill.id;
            const publishCount = pill.id === "published" ? publishes.items.length : 0;
            return (
              <button
                key={pill.id}
                type="button"
                data-active={active ? "true" : undefined}
                data-testid={pill.id === "published" ? "my-skills-published-filter-pill" : undefined}
                aria-pressed={active}
                onClick={() => setMineFilter(pill.id)}
                className="oc-skill-cat-pill inline-flex items-center gap-1.5 outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-10"
              >
                <span>{pill.label}</span>
                {publishCount > 0 && (
                  <span
                    data-testid="my-skills-published-count"
                    className="inline-flex min-w-4 items-center justify-center rounded-full bg-hover px-1.5 text-micro font-medium tabular-nums text-muted"
                  >
                    {publishCount}
                  </span>
                )}
              </button>
            );
          })}
        </fieldset>

        {mineFilter === "published" ? (
          <MyPublishesSection
            kind="skill"
            items={publishes.items}
            loading={publishes.loading}
            error={publishes.error}
            busyVersionId={publishes.busyVersionId}
            busySlug={publishes.busySlug}
            onRefresh={() => void publishes.refresh()}
            onPublishNew={openPublishNew}
            onEditAndResubmit={openPublishRevision}
            onWithdraw={(row) => void publishes.withdraw(row)}
            onUnlist={(row) => void publishes.unlist(row)}
          />
        ) : (
          <>
            {mineFilter === "all" && publishes.items.length > 0 && !search.trim() && (
              <MyPublishesSection
                kind="skill"
                variant="compact"
                items={publishes.items}
                loading={publishes.loading}
                error={publishes.error}
                busyVersionId={publishes.busyVersionId}
                busySlug={publishes.busySlug}
                onRefresh={() => void publishes.refresh()}
                onPublishNew={openPublishNew}
                onEditAndResubmit={openPublishRevision}
                onWithdraw={(row) => void publishes.withdraw(row)}
                onUnlist={(row) => void publishes.unlist(row)}
              />
            )}

            {visibleMyItems.length === 0 ? (
          <div className="oc-skill-store-card py-8">
            <EmptyState
              icon={search.trim() || mineFilter !== "all" ? SearchX : Sparkles}
              title={
                search.trim()
                  ? "没有匹配的技能"
                  : mineFilter !== "all"
                    ? "当前筛选下没有技能"
                    : "还没有我的技能"
              }
              hint={
                search.trim()
                  ? `在我的技能中没有找到包含「${search.trim()}」的条目。`
                  : mineFilter === "created"
                    ? "你还没有自建技能，可点击右上角「管理」立即创建。"
                    : mineFilter === "hub"
                      ? "还没有安装任何市场技能，去技能商店逛逛吧。"
                      : mineFilter === "disabled"
                        ? "当前没有已停用的技能。"
                        : "去技能商店一键安装常用技能，或点击右上角「管理」创建你的第一个专属技能。"
              }
              action={
                search.trim() ? (
                  <Button variant="secondary" size="sm" onClick={() => setSearch("")}>
                    清除搜索
                  </Button>
                ) : mineFilter !== "all" ? (
                  <Button variant="secondary" size="sm" onClick={() => setMineFilter("all")}>
                    查看全部技能
                  </Button>
                ) : (
                  <div className="flex flex-wrap items-center gap-2">
                    <Button variant="primary" size="sm" onClick={() => setSubView("home")}>
                      去技能商店看看
                    </Button>
                    <Button variant="secondary" size="sm" onClick={() => setCreateOpen(true)}>
                      从零新建技能
                    </Button>
                  </div>
                )
              }
            />
          </div>
        ) : (
          <ul
            data-testid="my-skills-list"
            className="grid grid-cols-1 gap-3 md:grid-cols-2 md:gap-3.5"
          >
            {visibleMyItems.map((item) => {
              const busy = busySlugs.has(item.id);
              const isWritableLocal = item.writable && !item.isHub;
              const sourceLabel = item.isHub ? "社区" : item.writable ? "自建" : "内置";
              return (
                <li
                  key={item.id}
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
                      onClick={() => setSelectedItemId(item.id)}
                      aria-haspopup="dialog"
                      aria-label={`查看 ${item.displayName}`}
                      className="flex min-w-0 flex-1 items-center gap-3.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-xl"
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
                          onCheckedChange={(checked) => void toggleSkillEnabled(item, checked)}
                          aria-label={item.enabled ? `停用 ${item.displayName}` : `启用 ${item.displayName}`}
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
                              onClick={() => void upgradeMarketplaceSkill(item)}
                              className="h-7 gap-1 rounded-full px-2.5 text-caption"
                            >
                              {busy ? <Spinner size={12} /> : <ArrowUpCircle size={12} aria-hidden="true" />}
                              <span>更新</span>
                            </Button>
                          )}
                          <Button
                            size="sm"
                            variant="secondary"
                            disabled={busy}
                            data-testid={`my-skill-uninstall-${item.slug}`}
                            aria-label={`卸载 ${item.displayName}`}
                            onClick={() => void uninstallMarketplaceSkill(item)}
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
                      <AlertTriangle size={13} strokeWidth={1.9} className="shrink-0" aria-hidden="true" />
                      <span className="min-w-0 flex-1">
                        {item.isRevoked
                          ? "该技能已被管理员撤销（可能存在安全或合规风险），建议立即卸载。"
                          : "该技能已被作者下架，不再提供更新与维护，建议评估后卸载。"}
                      </span>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
            )}
          </>
        )}

        {renderSharedDialogs()}
      </WorkspacePageShell>
    );
  }

  function renderSharedDialogs() {
    if (!auth) return null;
    const handleSkillForked = (created: { slug: string; description: string }) => {
      setSelectedItemId(null);
      setEditorTarget({
        skillName: created.slug,
        displayTitle:
          skillDisplayTitle({ name: created.slug, description: created.description }).title ||
          created.slug,
        writable: true,
        tab: "body",
      });
      refreshData();
    };
    return (
      <>
        {selectedItem && (
          <SkillDetailModal
            auth={auth}
            skill={toDetailSkillSummary(selectedItem)}
            marketplaceCard={selectedItem.marketplaceCard}
            installedRecord={selectedItem.installedRecord}
            isInstalled={selectedItem.installed}
            agents={agents}
            open={Boolean(selectedItem)}
            onClose={() => setSelectedItemId(null)}
            onChanged={refreshData}
            onAskInChat={onAskInChat}
            onForked={handleSkillForked}
            onInstall={() => installMarketplaceSkill(selectedItem)}
            onUpgrade={
              selectedItem.hasUpdate
                ? () => upgradeMarketplaceSkill(selectedItem)
                : undefined
            }
            onUninstall={
              selectedItem.isHub && selectedItem.installed
                ? () => uninstallMarketplaceSkill(selectedItem)
                : undefined
            }
            onOpenEditor={
              selectedItem.installed
                ? (tab = "body") => {
                    const target = selectedItem;
                    setSelectedItemId(null);
                    setEditorTarget({
                      skillName: target.slug,
                      displayTitle: target.displayName,
                      writable: target.writable,
                      tab,
                    });
                  }
                : undefined
            }
            onArchive={selectedItem.writable ? () => void handleArchiveSkill(selectedItem) : undefined}
            onDelete={selectedItem.writable ? () => handleDeleteSkill(selectedItem) : undefined}
            onPublishToCommunity={
              selectedItem.writable && !selectedItem.isHub ? openPublishFromSkill : undefined
            }
          />
        )}

        {editorTarget && (
          <SkillEditor
            auth={auth}
            skillName={editorTarget.skillName}
            displayTitle={editorTarget.displayTitle}
            open={Boolean(editorTarget)}
            initialTab={editorTarget.tab}
            rates={rates}
            onClose={() => setEditorTarget(null)}
            onChanged={refreshData}
            onForked={handleSkillForked}
            onDelete={
              editorTarget.writable
                ? async () => {
                    const matched = allItems.find((i) => i.slug === editorTarget.skillName);
                    return matched ? handleDeleteSkill(matched) : false;
                  }
                : undefined
            }
          />
        )}

        {createOpen && (
          <CreateSkillModal
            auth={auth}
            open={createOpen}
            onClose={() => setCreateOpen(false)}
            onAskInChat={onAskInChat}
            onCreated={(created) => {
              setCreateOpen(false);
              if (created) {
                const title =
                  skillDisplayTitle({ name: created.slug, description: created.description }).title ||
                  created.slug;
                setReadyGuidance({ slug: created.slug, displayName: title, kind: "created" });
                setSubView("mine");
              }
              refreshData();
            }}
          />
        )}

        {archiveOpen && (
          <LazyBoundary fallback={null}>
            <ContextArchiveDrawer
              open={archiveOpen}
              onOpenChange={setArchiveOpen}
              auth={auth}
              agentId={agents[0]?.id ?? "main"}
              initialTab="skills"
              onRestored={() => {
                notifySkillsCatalogChanged();
                refreshData();
              }}
            />
          </LazyBoundary>
        )}

        {publishOpen && (
          <CommunityPublishModal
            open={publishOpen}
            onOpenChange={(nextOpen) => {
              setPublishOpen(nextOpen);
              if (!nextOpen) {
                setPublishPreset(null);
                setPublishRevision(null);
              }
            }}
            auth={auth}
            kind="skill"
            initialSkill={publishPreset}
            localSkills={localSkills}
            revisionOf={publishRevision}
            existingPublishes={publishes.items}
            onPublished={() => {
              void publishes.refresh();
              refreshData();
            }}
          />
        )}
      </>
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
      headerRight={
        <>
          {auth && (
            <div className="relative hidden w-52 sm:block md:w-64">
              <Search
                size={14}
                strokeWidth={1.75}
                aria-hidden="true"
                className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-faint"
              />
              <input
                type="search"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="搜索技能"
                aria-label="搜索技能"
                className="h-8 w-full rounded-full border border-border bg-surface pl-8.5 pr-7 text-body text-fg outline-none transition-colors placeholder:text-faint hover:border-border-strong focus:border-border-strong focus-visible:ring-2 focus-visible:ring-ring"
              />
              {search && (
                <button
                  type="button"
                  aria-label="清空搜索"
                  onClick={() => setSearch("")}
                  className="absolute right-2 top-1/2 flex size-5 -translate-y-1/2 items-center justify-center rounded-full text-faint hover:bg-hover hover:text-fg"
                >
                  <X size={12} aria-hidden="true" />
                </button>
              )}
            </div>
          )}

          {auth && renderManageMenu("home")}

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
      {confirmDialogEl}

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
          <div className="relative sm:hidden">
            <Search
              size={15}
              strokeWidth={1.75}
              aria-hidden="true"
              className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 text-faint"
            />
            <input
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="搜索技能"
              aria-label="移动端搜索技能"
              className="h-11 w-full rounded-2xl border border-border bg-surface pl-10 pr-9 text-base text-fg outline-none placeholder:text-faint focus:border-border-strong focus-visible:ring-2 focus-visible:ring-ring"
            />
            {search && (
              <button
                type="button"
                aria-label="清空移动端搜索"
                onClick={() => setSearch("")}
                className="absolute right-2.5 top-1/2 flex size-7 -translate-y-1/2 items-center justify-center rounded-lg text-faint hover:bg-hover hover:text-fg"
              >
                <X size={14} aria-hidden="true" />
              </button>
            )}
          </div>

          {error && (
            <Alert
              tone="danger"
              density="compact"
              action={
                <Button size="sm" variant="secondary" onClick={refreshData}>
                  重试
                </Button>
              }
            >
              {error}
            </Alert>
          )}

          {renderReadyGuidanceBanner()}

          {/* 顶部独立入口卡：我的技能 */}
          <button
            type="button"
            data-testid="my-skills-entry-card"
            data-interactive="true"
            onClick={() => {
              setSearch("");
              setSubView("mine");
            }}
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
                  : !publishes.loading && publishes.items.length > 0
                    ? ` · ${publishes.items.length} 个社区发布`
                    : ""}
              </span>
            </span>
            <span className="flex shrink-0 items-center gap-1.5 text-muted">
              {!loading && mineWarningCount > 0 && (
                <span
                  data-testid="my-skills-warning-count"
                  className="inline-flex items-center gap-0.5 rounded-full bg-danger-soft px-2 py-0.5 text-caption font-medium tabular-nums text-danger"
                >
                  <AlertTriangle size={11} aria-hidden="true" />
                  <span>{mineWarningCount} 需关注</span>
                </span>
              )}
              {!loading && mineUpdateCount > 0 && (
                <span
                  data-testid="my-skills-update-count"
                  className="inline-flex items-center gap-0.5 rounded-full bg-accent-soft px-2 py-0.5 text-caption font-medium tabular-nums text-accent"
                >
                  <ArrowUpCircle size={11} aria-hidden="true" />
                  <span>{mineUpdateCount} 可更新</span>
                </span>
              )}
              {!loading && (
                <span
                  data-testid="my-skills-count"
                  className="inline-flex min-w-6 items-center justify-center rounded-full bg-hover px-2 py-0.5 text-caption font-medium tabular-nums text-muted"
                >
                  {myItems.length}
                </span>
              )}
              <ChevronRight size={17} strokeWidth={1.85} className="text-faint" aria-hidden="true" />
            </span>
          </button>

          {loading ? (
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
          ) : storeItems.length === 0 && !normalizedQuery && !searchingMarket && !error ? (
            <div data-testid="skills-store-empty" className="oc-skill-store-card py-8">
              <EmptyState
                icon={Sparkles}
                title="暂无上架的公开技能"
                hint={
                  myItems.length > 0
                    ? "技能商店当前还没有公开上架的技能；你可以先前往「我的技能」管理本地技能，或创建新的专属技能。"
                    : "技能商店当前还没有公开上架的技能；你可以在对话里把常用工作流沉淀成专属技能，或立即从零新建一个。"
                }
                action={
                  <div className="flex flex-wrap items-center gap-2">
                    {myItems.length > 0 && (
                      <Button
                        variant="primary"
                        size="sm"
                        data-testid="skills-store-empty-open-mine"
                        onClick={() => {
                          setSearch("");
                          setSubView("mine");
                        }}
                      >
                        查看我的技能
                      </Button>
                    )}
                    {onAskInChat && (
                      <Button
                        variant={myItems.length > 0 ? "secondary" : "primary"}
                        size="sm"
                        onClick={() => onAskInChat(CHAT_CREATE_TEMPLATES.skill)}
                      >
                        <MessageSquarePlus size={14} aria-hidden="true" /> 对话引导创建
                      </Button>
                    )}
                    <Button variant="secondary" size="sm" onClick={() => setCreateOpen(true)}>
                      <Plus size={14} aria-hidden="true" /> 从零新建技能
                    </Button>
                  </div>
                }
              />
            </div>
          ) : (
            <>
              {/* 横向精选卡行（参考图 1：44px 图标 + 标题 + 右上角 `+`/`✓` + 2 行简介；桌面端提供左右翻页与边缘渐隐） */}
              {featuredItems.length > 0 && (
                <section aria-label="精选技能" className="relative">
                  <div
                    ref={featuredStripRef}
                    data-testid="skills-featured-strip"
                    onScroll={updateFeaturedScrollState}
                    className="oc-skill-featured-strip no-scrollbar"
                  >
                    {featuredItems.map((item) => (
                      <article
                        key={item.id}
                        data-featured-skill={item.slug}
                        data-interactive="true"
                        onClick={() => setSelectedItemId(item.id)}
                        onKeyDown={(e) => {
                          if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) {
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
                            className="min-w-0 flex-1 truncate text-left text-title font-semibold leading-snug tracking-tight text-fg outline-none focus-visible:underline"
                          >
                            {item.displayName}
                          </button>
                          {renderQuickActionBtn(item)}
                        </div>
                        <p className="mt-3 line-clamp-2 text-meta leading-relaxed text-muted">
                          {item.summary}
                        </p>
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

              {/* 「推荐」区块（参考图 1：标题 + 分类胶囊 + 极简白底圆角卡列表） */}
              <section data-testid="skills-recommended-section" className="flex flex-col gap-3.5">
                <div className="flex items-center justify-between gap-2">
                  <h2 className="text-lg font-semibold tracking-tight text-fg">推荐</h2>
                  {normalizedQuery && (
                    <span className="inline-flex items-center gap-1.5 text-caption tabular-nums text-faint">
                      {searchingMarket && <Spinner size={12} />}
                      {searchingMarket ? "正在检索社区技能…" : `匹配 ${recommendedItems.length} 个技能`}
                    </span>
                  )}
                </div>

                {/* 分类胶囊（动态隐藏空类目） */}
                <fieldset
                  aria-label="技能分类筛选"
                  className="no-scrollbar m-0 flex min-w-0 items-center gap-1.5 overflow-x-auto border-0 p-0 pb-0.5"
                >
                  <button
                    type="button"
                    data-active={effectiveCategory === "all" ? "true" : undefined}
                    aria-pressed={effectiveCategory === "all"}
                    onClick={() => setActiveCategory("all")}
                    className="oc-skill-cat-pill outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-10"
                  >
                    全部
                  </button>
                  {availableCategories.map((cat) => {
                    const active = effectiveCategory === cat;
                    return (
                      <button
                        key={cat}
                        type="button"
                        data-active={active ? "true" : undefined}
                        aria-pressed={active}
                        onClick={() => setActiveCategory(cat)}
                        className="oc-skill-cat-pill outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-10"
                      >
                        {cat}
                      </button>
                    );
                  })}
                </fieldset>

                {recommendedItems.length === 0 ? (
                  searchingMarket ? (
                    <div
                      data-testid="skills-search-loading"
                      className="oc-skill-store-card flex items-center justify-center gap-2 py-8 text-body text-muted"
                    >
                      <Spinner size={16} />
                      <span>正在检索社区技能…</span>
                    </div>
                  ) : (
                    <div className="oc-skill-store-card py-8">
                      <EmptyState
                        icon={SearchX}
                        title="没有找到匹配的技能"
                        hint={
                          normalizedQuery
                            ? `没有名称、简介或标签包含「${search.trim()}」的技能。`
                            : "当前分类下暂时没有技能。"
                        }
                        action={
                          <Button
                            variant="secondary"
                            size="sm"
                            onClick={() => {
                              setSearch("");
                              setActiveCategory("all");
                            }}
                          >
                            重置筛选
                          </Button>
                        }
                      />
                    </div>
                  )
                ) : (
                  <ul
                    data-testid="skills-recommended-list"
                    className="grid grid-cols-1 gap-3 md:grid-cols-2 md:gap-3.5"
                  >
                    {recommendedItems.map((item) => (
                      <li
                        key={item.id}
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
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              setSelectedItemId(item.id);
                            }}
                            className="truncate text-left text-title font-semibold leading-snug tracking-tight text-fg outline-none focus-visible:underline"
                          >
                            {item.displayName}
                          </button>
                          <p className="line-clamp-2 text-meta leading-relaxed text-muted">
                            {item.summary}
                          </p>
                        </div>
                        {renderQuickActionBtn(item)}
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            </>
          )}
        </div>
      )}

      {renderSharedDialogs()}
    </WorkspacePageShell>
  );
}
