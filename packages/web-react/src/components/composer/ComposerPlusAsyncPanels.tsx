import { Check, ChevronRight, KeyRound, Loader2, Sparkles } from "lucide-react";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { type Agent, MAIN_AGENT, agentFromApiRow } from "../../lib/agents";
import { api, apiErrorMessage, fetchJsonWithCredentials } from "../../lib/api";
import {
  EXPERT_TEAM_EXECUTION_MODE_LABELS,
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
import type { AuthSession, MarketplaceCard, ProjectAsset, SkillSummary } from "../../lib/types";
import { cn } from "../../lib/utils";
import type {
  ComposerAuthInput,
  ComposerLibraryFileRef,
  ComposerSkillRef,
} from "../ComposerPlusMenu";
import { LazyBoundary } from "../ChunkErrorBoundary";
import { ExpertAvatar } from "../ui/ExpertAvatar";
import { createRetryableLazy } from "../ui/retryableLazy";
import {
  fetchComposerSkillsWithAuth,
  filterComposerSkills,
  subscribeSkillsCatalogChanged,
} from "../../lib/composerSkillsHelper";

const LibraryFileTileLazy = createRetryableLazy(() =>
  import("../library/LibraryFileVisual").then((m) => ({ default: m.LibraryFileTile })),
);

function isAuthSession(auth: ComposerAuthInput): auth is AuthSession {
  return (
    typeof auth === "object" &&
    auth !== null &&
    "snapshot" in auth &&
    typeof (auth as AuthSession).snapshot === "function"
  );
}

function formatFileSize(bytes?: number | null): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

async function fetchLibraryAssetsWithAuth(auth: ComposerAuthInput): Promise<ProjectAsset[]> {
  if (isAuthSession(auth)) {
    return api.searchProjectAssets(auth, "", { limit: 20 });
  }
  const headers = auth && typeof auth === "object" ? auth : undefined;
  const data = await fetchJsonWithCredentials<{ assets?: ProjectAsset[] }>(
    "/api/project-assets?limit=20",
    headers,
  );
  return Array.isArray(data?.assets) ? data.assets : [];
}

function ensureMainFirst(list: readonly Agent[]): Agent[] {
  const seen = new Set<string>();
  const normalized: Agent[] = [];
  let mainItem: Agent | null = null;
  for (const item of list) {
    if (!item || !item.id || seen.has(item.id)) continue;
    seen.add(item.id);
    if (item.id === MAIN_AGENT.id || item.isDefault) {
      mainItem = item;
    } else {
      normalized.push(item);
    }
  }
  return [mainItem ?? MAIN_AGENT, ...normalized];
}

type MyAgentApiRow = {
  id: string;
  name: string;
  description?: string;
  avatarEmoji?: string | null;
  avatarUrl?: string | null;
  installed?: boolean;
  isDefault?: boolean;
  preset?: boolean;
  capabilityReadiness?: { ready: boolean; needsAuthorization?: string[] };
};

async function fetchComposerExpertsWithAuth(
  auth: ComposerAuthInput,
): Promise<{ agents: Agent[]; privateIds: Set<string> }> {
  let myRows: MyAgentApiRow[] = [];
  let localRows: LocalAgentRecord[] = [];
  if (isAuthSession(auth)) {
    const [myRes, localRes] = await Promise.all([
      api.listMyAgents(auth),
      expertLocalApi.listLocalAgents(auth).catch(() => [] as LocalAgentRecord[]),
    ]);
    myRows = myRes;
    localRows = localRes;
  } else {
    const headers = auth && typeof auth === "object" ? auth : undefined;
    const [myData, localData] = await Promise.all([
      fetchJsonWithCredentials<{ agents?: MyAgentApiRow[] } | MyAgentApiRow[]>(
        "/api/marketplace/my-agents",
        headers,
      ),
      fetchJsonWithCredentials<{ agents?: LocalAgentRecord[] } | LocalAgentRecord[]>(
        "/api/agents",
        headers,
      ).catch(() => ({ agents: [] as LocalAgentRecord[] })),
    ]);
    myRows = Array.isArray(myData) ? myData : Array.isArray(myData?.agents) ? myData.agents : [];
    localRows = Array.isArray(localData)
      ? localData
      : Array.isArray(localData?.agents)
        ? localData.agents
        : [];
  }
  const mapped = myRows.map(agentFromApiRow);
  const existingIds = new Set(mapped.map((a) => a.id));
  const privateRows = localRows.filter(
    (row) => row && typeof row.id === "string" && row.source === "private" && !existingIds.has(row.id),
  );
  const privateMapped = privateRows.map(localPrivateAgentToAgent);
  return {
    agents: ensureMainFirst([...mapped, ...privateMapped]),
    privateIds: new Set(privateRows.map((row) => row.id)),
  };
}

export default function ComposerPlusAsyncPanels({
  panel,
  auth,
  query,
  selectedSkillNames,
  selectedLibraryIds,
  onSelectSkill,
  onSelectLibraryFile,
  knownAgents,
  currentAgentId,
  activeExpertIsTeam = false,
  activeExpertTeamId,
  onSelectExpert,
  onSelectExpertTeam,
  onOpenExperts,
  onOpenPluginAuth,
  handoffToOverlay,
  onClose,
  handleSubPanelKeyDown,
  subListRef,
  renderSubPanelHeader,
}: {
  panel: "skills" | "experts" | "library";
  auth?: ComposerAuthInput;
  query: string;
  selectedSkillNames?: ReadonlySet<string>;
  selectedLibraryIds?: ReadonlySet<string>;
  onSelectSkill?: (skill: ComposerSkillRef) => void;
  onSelectLibraryFile?: (file: ComposerLibraryFileRef) => void;
  knownAgents?: readonly Agent[];
  currentAgentId?: string;
  activeExpertIsTeam?: boolean;
  activeExpertTeamId?: string | null;
  onSelectExpert?: (agent: Agent) => void;
  onSelectExpertTeam?: (team: ExpertTeamPreset, leadAgent?: Agent) => void;
  onOpenExperts?: () => void;
  onOpenPluginAuth?: (agent: Agent) => void;
  handoffToOverlay?: (action: () => void, opts?: { close?: boolean }) => void;
  onClose: () => void;
  handleSubPanelKeyDown: (e: ReactKeyboardEvent<HTMLElement>) => void;
  subListRef: RefObject<HTMLDivElement | null>;
  renderSubPanelHeader: (title: string, searchPlaceholder: string) => ReactNode;
}) {
  const [skills, setSkills] = useState<SkillSummary[]>([]);
  const [skillsStatus, setSkillsStatus] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const skillsStatusRef = useRef(skillsStatus);
  skillsStatusRef.current = skillsStatus;
  const skillsReqIdRef = useRef(0);

  const hasKnownAgents = Boolean(knownAgents && knownAgents.length > 0);
  const [experts, setExperts] = useState<Agent[]>(() =>
    hasKnownAgents ? ensureMainFirst(knownAgents as readonly Agent[]) : [],
  );
  const [privateExpertIds, setPrivateExpertIds] = useState<ReadonlySet<string>>(() => new Set());
  const [expertsStatus, setExpertsStatus] = useState<"idle" | "loading" | "ready" | "error">(() =>
    hasKnownAgents ? "ready" : "idle",
  );
  const expertsStatusRef = useRef(expertsStatus);
  expertsStatusRef.current = expertsStatus;
  const expertsHasDataRef = useRef(hasKnownAgents);
  expertsHasDataRef.current = experts.length > 0;
  const expertsReqIdRef = useRef(0);

  const hasTeamsTab = Boolean(onSelectExpertTeam);
  const [expertsTab, setExpertsTab] = useState<"experts" | "teams">(() =>
    activeExpertIsTeam && hasTeamsTab ? "teams" : "experts",
  );
  const effectiveExpertsTab: "experts" | "teams" = hasTeamsTab ? expertsTab : "experts";
  const [marketAgents, setMarketAgents] = useState<MarketplaceCard[]>([]);
  const [marketAgentsStatus, setMarketAgentsStatus] = useState<"idle" | "loading" | "ready">("idle");
  const marketFetchedAuthRef = useRef<AuthSession | null>(null);
  const marketReqIdRef = useRef(0);
  const [installingTeamId, setInstallingTeamId] = useState<string | null>(null);
  const [teamInstallError, setTeamInstallError] = useState<string | null>(null);
  const mountedRef = useRef(true);

  const [assets, setAssets] = useState<ProjectAsset[]>([]);
  const [assetsStatus, setAssetsStatus] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const assetsReqIdRef = useRef(0);

  useEffect(() => {
    if (!knownAgents || knownAgents.length === 0) return;
    setExperts((prev) => {
      if (prev.length === 0) return ensureMainFirst(knownAgents);
      const byId = new Map(prev.map((a) => [a.id, a]));
      for (const item of knownAgents) {
        if (!byId.has(item.id)) byId.set(item.id, item);
      }
      return ensureMainFirst(Array.from(byId.values()));
    });
    if (expertsStatusRef.current === "idle") {
      setExpertsStatus("ready");
    }
  }, [knownAgents]);

  const loadSkills = useCallback(
    (opts?: { silent?: boolean }) => {
      const reqId = ++skillsReqIdRef.current;
      if (!opts?.silent) {
        setSkillsStatus("loading");
      }
      void fetchComposerSkillsWithAuth(auth)
        .then((list) => {
          if (skillsReqIdRef.current !== reqId) return;
          setSkills(list);
          setSkillsStatus("ready");
        })
        .catch(() => {
          if (skillsReqIdRef.current !== reqId) return;
          if (!opts?.silent || skillsStatusRef.current !== "ready") {
            setSkillsStatus("error");
          }
        });
    },
    [auth],
  );

  const loadExperts = useCallback(
    (opts?: { silent?: boolean }) => {
      if (!auth) {
        if (knownAgents && knownAgents.length > 0) {
          setExperts(ensureMainFirst(knownAgents));
        } else {
          setExperts([MAIN_AGENT]);
        }
        setExpertsStatus("ready");
        return;
      }
      const reqId = ++expertsReqIdRef.current;
      if (!opts?.silent && !expertsHasDataRef.current) {
        setExpertsStatus("loading");
      }
      void fetchComposerExpertsWithAuth(auth)
        .then(({ agents, privateIds }) => {
          if (expertsReqIdRef.current !== reqId) return;
          setExperts(agents);
          setPrivateExpertIds(privateIds);
          setExpertsStatus("ready");
        })
        .catch(() => {
          if (expertsReqIdRef.current !== reqId) return;
          if (!expertsHasDataRef.current) {
            setExpertsStatus("error");
          }
        });
    },
    [auth, knownAgents],
  );

  const loadAssets = useCallback(() => {
    const reqId = ++assetsReqIdRef.current;
    setAssetsStatus("loading");
    void import("../library/LibraryFileVisual").catch(() => {});
    void fetchLibraryAssetsWithAuth(auth)
      .then((list) => {
        if (assetsReqIdRef.current !== reqId) return;
        setAssets(list);
        setAssetsStatus("ready");
      })
      .catch(() => {
        if (assetsReqIdRef.current !== reqId) return;
        setAssetsStatus("error");
      });
  }, [auth]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      skillsReqIdRef.current += 1;
      expertsReqIdRef.current += 1;
      marketReqIdRef.current += 1;
      assetsReqIdRef.current += 1;
    };
  }, []);

  useEffect(() => {
    if (panel === "skills") {
      loadSkills({ silent: skillsStatusRef.current === "ready" });
    } else if (panel === "experts") {
      loadExperts({ silent: expertsHasDataRef.current || expertsStatusRef.current === "ready" });
    } else if (panel === "library" && assetsStatus === "idle") {
      loadAssets();
    }
  }, [panel, assetsStatus, loadSkills, loadExperts, loadAssets]);

  useEffect(() => {
    if (panel !== "experts" || !hasTeamsTab) return;
    if (effectiveExpertsTab !== "teams" && !activeExpertIsTeam) return;
    if (!isAuthSession(auth)) return;
    if (marketFetchedAuthRef.current === auth) return;
    marketFetchedAuthRef.current = auth;
    const reqId = ++marketReqIdRef.current;
    setMarketAgentsStatus("loading");
    void api
      .searchMarketplace(auth, "", "agent", 50)
      .catch(() => ({ results: [] as MarketplaceCard[] }))
      .then((res) => {
        if (!mountedRef.current || marketReqIdRef.current !== reqId) return;
        setMarketAgents(Array.isArray(res?.results) ? res.results : []);
        setMarketAgentsStatus("ready");
      });
  }, [panel, hasTeamsTab, effectiveExpertsTab, activeExpertIsTeam, auth]);

  useEffect(() => {
    if (panel !== "skills") return;
    return subscribeSkillsCatalogChanged(() => {
      loadSkills({ silent: skillsStatusRef.current === "ready" });
    });
  }, [panel, loadSkills]);

  const enabledSkillsCount = useMemo(
    () => filterComposerSkills(skills, "", { onlyEnabled: true }).length,
    [skills],
  );

  const filteredSkills = useMemo(
    () => filterComposerSkills(skills, query, { onlyEnabled: true }),
    [skills, query],
  );

  const filteredExperts = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return experts;
    return experts.filter((item) => {
      const isPrivate = privateExpertIds.has(item.id);
      return (
        item.name.toLowerCase().includes(q) ||
        item.id.toLowerCase().includes(q) ||
        (item.description ?? "").toLowerCase().includes(q) ||
        (item.isDefault && ("默认".includes(q) || "全能".includes(q))) ||
        (isPrivate && "私用".includes(q))
      );
    });
  }, [experts, privateExpertIds, query]);

  const expertsById = useMemo(() => new Map(experts.map((item) => [item.id, item])), [experts]);
  const marketAgentsBySlug = useMemo(
    () => new Map(marketAgents.map((card) => [card.slug, card])),
    [marketAgents],
  );

  const availableTeams = useMemo(() => {
    if (!hasTeamsTab) return [];
    const availableSlugs = new Set<string>();
    for (const item of experts) {
      if (item.id) availableSlugs.add(item.id);
    }
    for (const card of marketAgents) {
      if (card.slug) availableSlugs.add(card.slug);
    }
    return resolveAvailableExpertTeams(availableSlugs);
  }, [hasTeamsTab, experts, marketAgents]);

  const filteredTeams = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return availableTeams;
    return availableTeams.filter((team) => {
      const modeLabel = EXPERT_TEAM_EXECUTION_MODE_LABELS[team.executionMode] ?? "";
      return (
        team.name.toLowerCase().includes(q) ||
        team.nickname.toLowerCase().includes(q) ||
        team.id.toLowerCase().includes(q) ||
        team.description.toLowerCase().includes(q) ||
        team.capabilities.some((cap) => cap.toLowerCase().includes(q)) ||
        modeLabel.toLowerCase().includes(q) ||
        (Boolean(team.readOnly) && "只读".includes(q))
      );
    });
  }, [availableTeams, query]);

  const handleSelectTeam = useCallback(
    async (team: ExpertTeamPreset) => {
      if (installingTeamId) return;
      setTeamInstallError(null);
      const leadSlug = team.memberSlugs[0];
      const installedLead = leadSlug ? expertsById.get(leadSlug) : undefined;

      if (installedLead) {
        if (installedLead.ready === false) {
          if (onOpenPluginAuth) {
            if (handoffToOverlay) {
              handoffToOverlay(() => onOpenPluginAuth(installedLead), { close: true });
            } else {
              onClose();
              onOpenPluginAuth(installedLead);
            }
          }
          return;
        }
        onSelectExpertTeam?.(team, installedLead);
        onClose();
        return;
      }

      const marketLead = leadSlug ? marketAgentsBySlug.get(leadSlug) : undefined;
      if (leadSlug && marketLead && isAuthSession(auth)) {
        setInstallingTeamId(team.id);
        try {
          const detail = await api.getMarketplaceDetail(auth, leadSlug);
          const installRes = await api.installMarketplace(auth, detail.versionId);
          if (!mountedRef.current) return;
          const meta = resolveExpertMeta(leadSlug, {
            displayName: detail.name || marketLead.name,
            description: detail.description || marketLead.description,
            category: marketLead.category ? normalizeExpertCategory(marketLead.category) : undefined,
          });
          const installedAgent: Agent = {
            id: leadSlug,
            name: detail.name || marketLead.name || meta.displayName,
            description: detail.description || marketLead.description || meta.description,
            avatarUrl: meta.avatarUrl || null,
            avatarEmoji: meta.avatarEmoji ?? null,
            installed: true,
            preset: marketLead.preset ?? detail.preset,
            ready: installRes.ready,
            needsAuthorization: installRes.needsAuthorization,
          };
          setExperts((prev) =>
            ensureMainFirst(
              prev.some((a) => a.id === installedAgent.id)
                ? prev.map((a) => (a.id === installedAgent.id ? installedAgent : a))
                : [...prev, installedAgent],
            ),
          );
          if (installRes.ready === false || (installRes.needsAuthorization?.length ?? 0) > 0) {
            if (onOpenPluginAuth) {
              if (handoffToOverlay) {
                handoffToOverlay(() => onOpenPluginAuth(installedAgent), { close: true });
              } else {
                onClose();
                onOpenPluginAuth(installedAgent);
              }
            } else {
              setTeamInstallError("该专家团队长需先完成插件授权后再使用");
            }
            return;
          }
          onSelectExpertTeam?.(team, installedAgent);
          onClose();
        } catch (err) {
          if (mountedRef.current) {
            setTeamInstallError(apiErrorMessage(err, "启用专家团失败，请稍后重试"));
          }
        } finally {
          if (mountedRef.current) {
            setInstallingTeamId(null);
          }
        }
        return;
      }

      onSelectExpertTeam?.(team);
      onClose();
    },
    [
      auth,
      expertsById,
      handoffToOverlay,
      installingTeamId,
      marketAgentsBySlug,
      onClose,
      onOpenPluginAuth,
      onSelectExpertTeam,
    ],
  );

  const filteredAssets = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return assets;
    return assets.filter((a) => a.name.toLowerCase().includes(q));
  }, [assets, query]);

  if (panel === "skills") {
    return (
      <div
        data-testid="composer-menu-skills-panel"
        onKeyDown={handleSubPanelKeyDown}
        className="flex flex-col"
      >
        {renderSubPanelHeader("使用技能", "搜索已安装技能…")}
        <div ref={subListRef} className="max-h-60 overflow-y-auto">
          {skillsStatus === "loading" && (
            <div className="flex items-center justify-center gap-2 py-6 text-caption text-faint">
              <Loader2 size={14} className="animate-spin" />
              <span>正在加载技能…</span>
            </div>
          )}
          {skillsStatus === "error" && (
            <div className="flex flex-col items-center gap-2 py-5 text-center text-caption text-faint">
              <span>暂未获取到技能列表</span>
              <button
                type="button"
                onClick={() => loadSkills({ silent: false })}
                className="rounded-md px-2 py-1 text-caption font-medium text-accent hover:bg-hover"
              >
                重试
              </button>
            </div>
          )}
          {skillsStatus === "ready" && filteredSkills.length === 0 && (
            <div className="py-6 text-center text-caption text-faint">
              {enabledSkillsCount === 0 ? "暂无已启用技能" : "没有匹配的技能"}
            </div>
          )}
          {skillsStatus === "ready" &&
            filteredSkills.map((item) => {
              const active = selectedSkillNames?.has(item.slug) ?? false;
              return (
                <button
                  key={item.slug}
                  type="button"
                  data-plus-menu-option="true"
                  data-testid={`composer-skill-option-${item.slug}`}
                  onClick={() => {
                    onSelectSkill?.({
                      name: item.slug,
                      displayName: item.title,
                      description: item.skill.description,
                    });
                    onClose();
                  }}
                  className="flex w-full items-start gap-2 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-hover focus-visible:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                >
                  <Sparkles
                    size={14}
                    strokeWidth={1.65}
                    aria-hidden
                    className={cn("mt-0.5 shrink-0", active ? "text-accent" : "text-muted")}
                  />
                  <span className="min-w-0 flex-1">
                    <span className="flex items-baseline gap-1.5">
                      <span className="truncate text-body font-medium text-fg">
                        {item.title}
                      </span>
                      <span className="shrink-0 font-mono text-micro text-faint">
                        /{item.slug}
                      </span>
                    </span>
                    {item.summary && (
                      <span className="mt-0.5 block truncate text-caption text-faint">
                        {item.summary}
                      </span>
                    )}
                  </span>
                  {active && (
                    <Check size={14} strokeWidth={2} aria-hidden className="mt-0.5 shrink-0 text-accent" />
                  )}
                </button>
              );
            })}
        </div>
      </div>
    );
  }

  if (panel === "experts") {
    const teamsLoading =
      (expertsStatus === "loading" || marketAgentsStatus === "loading") && availableTeams.length === 0;
    return (
      <div
        data-testid="composer-menu-experts-panel"
        onKeyDown={handleSubPanelKeyDown}
        className="flex flex-col"
      >
        {renderSubPanelHeader(
          "使用专家",
          effectiveExpertsTab === "teams" ? "搜索专家团名称或能力…" : "搜索已安装或私用专家…",
        )}
        {hasTeamsTab && (
          <div
            role="tablist"
            aria-label="切换专家或专家团"
            className="mb-1.5 grid grid-cols-2 gap-1 rounded-lg bg-bg/70 p-0.5"
          >
            <button
              type="button"
              role="tab"
              aria-selected={effectiveExpertsTab === "experts"}
              data-testid="composer-experts-tab-single"
              onClick={() => {
                setExpertsTab("experts");
                setTeamInstallError(null);
              }}
              className={cn(
                "rounded-md px-2 py-1 text-caption font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                effectiveExpertsTab === "experts"
                  ? "bg-surface text-fg shadow-xs"
                  : "text-muted hover:text-fg",
              )}
            >
              专家
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={effectiveExpertsTab === "teams"}
              data-testid="composer-experts-tab-teams"
              onClick={() => {
                setExpertsTab("teams");
                setTeamInstallError(null);
              }}
              className={cn(
                "rounded-md px-2 py-1 text-caption font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                effectiveExpertsTab === "teams"
                  ? "bg-surface text-fg shadow-xs"
                  : "text-muted hover:text-fg",
              )}
            >
              专家团
            </button>
          </div>
        )}
        <div ref={subListRef} className="max-h-60 overflow-y-auto">
          {effectiveExpertsTab === "teams" ? (
            <>
              {teamInstallError && (
                <div
                  role="alert"
                  data-testid="composer-expert-team-error"
                  className="oc-callout oc-callout-danger mb-1 rounded-lg px-2.5 py-1.5 text-caption text-danger"
                >
                  {teamInstallError}
                </div>
              )}
              {teamsLoading && (
                <div className="flex items-center justify-center gap-2 py-6 text-caption text-faint">
                  <Loader2 size={14} className="animate-spin" />
                  <span>正在加载专家团…</span>
                </div>
              )}
              {!teamsLoading && availableTeams.length === 0 && (
                <div className="py-6 text-center text-caption text-faint">暂无可用专家团</div>
              )}
              {!teamsLoading && availableTeams.length > 0 && filteredTeams.length === 0 && (
                <div className="py-6 text-center text-caption text-faint">没有匹配的专家团</div>
              )}
              {filteredTeams.map((team) => {
                const leadSlug = team.memberSlugs[0];
                const installedLead = leadSlug ? expertsById.get(leadSlug) : undefined;
                const unavailable = installedLead?.ready === false;
                const isInstalling = installingTeamId === team.id;
                const active = Boolean(activeExpertIsTeam && activeExpertTeamId === team.id);
                const modeLabel = EXPERT_TEAM_EXECUTION_MODE_LABELS[team.executionMode];
                return (
                  <button
                    key={team.id}
                    type="button"
                    data-plus-menu-option="true"
                    data-testid={`composer-expert-team-option-${team.id}`}
                    disabled={Boolean(installingTeamId) && !isInstalling}
                    aria-busy={isInstalling || undefined}
                    aria-disabled={unavailable && !onOpenPluginAuth ? true : undefined}
                    onClick={() => {
                      void handleSelectTeam(team);
                    }}
                    className={cn(
                      "flex w-full items-start gap-2 rounded-lg px-2.5 py-2 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:opacity-60",
                      unavailable && !onOpenPluginAuth
                        ? "cursor-not-allowed opacity-60"
                        : "hover:bg-hover focus-visible:bg-hover",
                      active && "bg-accent-soft/45",
                    )}
                  >
                    <ExpertAvatar
                      slug={team.id}
                      name={team.name}
                      avatarUrl={team.avatarUrl}
                      fallbackEmoji={team.avatarEmoji}
                      size={24}
                      shape="circle"
                      className="mt-0.5 shrink-0"
                    />
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center gap-1.5">
                        <span className="truncate text-body font-medium text-fg">{team.name}</span>
                        {modeLabel && (
                          <span className="shrink-0 rounded bg-hover px-1.5 py-0.5 text-micro font-medium text-muted">
                            {modeLabel}
                          </span>
                        )}
                        {team.readOnly && (
                          <span className="shrink-0 rounded bg-info-soft px-1.5 py-0.5 text-micro font-medium text-info">
                            只读
                          </span>
                        )}
                        {unavailable && (
                          <span className="inline-flex shrink-0 items-center gap-0.5 rounded bg-warning-soft px-1.5 py-0.5 text-micro font-medium text-warning">
                            <KeyRound size={10} strokeWidth={2} aria-hidden />
                            <span>待授权</span>
                          </span>
                        )}
                      </span>
                      <span className="mt-0.5 block truncate text-caption text-faint">
                        {team.description}
                      </span>
                    </span>
                    {isInstalling ? (
                      <Loader2 size={14} className="mt-0.5 shrink-0 animate-spin text-accent" aria-hidden />
                    ) : active ? (
                      <Check size={14} strokeWidth={2} aria-hidden className="mt-0.5 shrink-0 text-accent" />
                    ) : null}
                  </button>
                );
              })}
            </>
          ) : (
            <>
              {expertsStatus === "loading" && experts.length === 0 && (
                <div className="flex items-center justify-center gap-2 py-6 text-caption text-faint">
                  <Loader2 size={14} className="animate-spin" />
                  <span>正在加载专家…</span>
                </div>
              )}
              {expertsStatus === "error" && experts.length === 0 && (
                <div className="flex flex-col items-center gap-2 py-5 text-center text-caption text-faint">
                  <span>暂未获取到专家列表</span>
                  <button
                    type="button"
                    onClick={() => loadExperts({ silent: false })}
                    className="rounded-md px-2 py-1 text-caption font-medium text-accent hover:bg-hover"
                  >
                    重试
                  </button>
                </div>
              )}
              {experts.length > 0 && filteredExperts.length === 0 && (
                <div className="py-6 text-center text-caption text-faint">没有匹配的专家</div>
              )}
              {filteredExperts.map((item) => {
                const isDefault = Boolean(item.isDefault || item.id === MAIN_AGENT.id);
                const isPrivate = privateExpertIds.has(item.id);
                const unavailable = item.ready === false;
                const active =
                  !unavailable &&
                  !activeExpertIsTeam &&
                  (currentAgentId ? item.id === currentAgentId : isDefault);
                return (
                  <button
                    key={item.id}
                    type="button"
                    data-plus-menu-option="true"
                    data-testid={`composer-expert-option-${item.id}`}
                    aria-disabled={unavailable && !onOpenPluginAuth ? true : undefined}
                    onClick={() => {
                      if (unavailable) {
                        if (onOpenPluginAuth) {
                          if (handoffToOverlay) {
                            handoffToOverlay(() => onOpenPluginAuth(item), { close: true });
                          } else {
                            onClose();
                            onOpenPluginAuth(item);
                          }
                        }
                        return;
                      }
                      onSelectExpert?.(item);
                      onClose();
                    }}
                    className={cn(
                      "flex w-full items-start gap-2 rounded-lg px-2.5 py-2 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                      unavailable && !onOpenPluginAuth
                        ? "cursor-not-allowed opacity-60"
                        : "hover:bg-hover focus-visible:bg-hover",
                      active && "bg-accent-soft/45",
                    )}
                  >
                    <ExpertAvatar
                      slug={item.id}
                      name={item.name}
                      avatarUrl={item.avatarUrl}
                      fallbackEmoji={item.avatarEmoji}
                      size={24}
                      shape="circle"
                      className="mt-0.5 shrink-0"
                    />
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center gap-1.5">
                        <span className="truncate text-body font-medium text-fg">{item.name}</span>
                        {isDefault && (
                          <span className="shrink-0 rounded bg-hover px-1.5 py-0.5 text-micro font-medium text-muted">
                            默认
                          </span>
                        )}
                        {isPrivate && (
                          <span className="shrink-0 rounded bg-info-soft px-1.5 py-0.5 text-micro font-medium text-info">
                            私用
                          </span>
                        )}
                        {unavailable && (
                          <span className="inline-flex shrink-0 items-center gap-0.5 rounded bg-warning-soft px-1.5 py-0.5 text-micro font-medium text-warning">
                            <KeyRound size={10} strokeWidth={2} aria-hidden />
                            <span>待授权</span>
                          </span>
                        )}
                      </span>
                      {item.description && (
                        <span className="mt-0.5 block truncate text-caption text-faint">
                          {item.description}
                        </span>
                      )}
                    </span>
                    {active && (
                      <Check size={14} strokeWidth={2} aria-hidden className="mt-0.5 shrink-0 text-accent" />
                    )}
                  </button>
                );
              })}
            </>
          )}
        </div>
        {onOpenExperts && (
          <div className="mt-1 border-t border-border/60 pt-1">
            <button
              type="button"
              data-testid="composer-menu-open-experts"
              onClick={() => {
                if (handoffToOverlay) {
                  handoffToOverlay(onOpenExperts, { close: true });
                } else {
                  onClose();
                  onOpenExperts();
                }
              }}
              className="flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-caption font-medium text-muted transition-colors hover:bg-hover hover:text-fg focus-visible:bg-hover focus-visible:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            >
              <span>前往专家广场</span>
              <ChevronRight size={13} strokeWidth={1.75} aria-hidden className="shrink-0 text-faint" />
            </button>
          </div>
        )}
      </div>
    );
  }

  return (
    <div
      data-testid="composer-menu-library-panel"
      onKeyDown={handleSubPanelKeyDown}
      className="flex flex-col"
    >
      {renderSubPanelHeader("资料库文件", "搜索上传资料或产出文件…")}
      <div ref={subListRef} className="max-h-60 overflow-y-auto">
        {assetsStatus === "loading" && (
          <div className="flex items-center justify-center gap-2 py-6 text-caption text-faint">
            <Loader2 size={14} className="animate-spin" />
            <span>正在加载资料库…</span>
          </div>
        )}
        {assetsStatus === "error" && (
          <div className="flex flex-col items-center gap-2 py-5 text-center text-caption text-faint">
            <span>暂未获取到资料库文件</span>
            <button
              type="button"
              onClick={() => setAssetsStatus("idle")}
              className="rounded-md px-2 py-1 text-caption font-medium text-accent hover:bg-hover"
            >
              重试
            </button>
          </div>
        )}
        {assetsStatus === "ready" && filteredAssets.length === 0 && (
          <div className="py-6 text-center text-caption text-faint">
            {assets.length === 0 ? "资料库暂无文件" : "没有匹配的文件"}
          </div>
        )}
        {assetsStatus === "ready" &&
          filteredAssets.map((asset) => {
            const active = selectedLibraryIds?.has(asset.id) ?? false;
            const sizeLabel = formatFileSize(asset.sizeBytes);
            const sourceLabel = asset.source === "output" ? "产出" : "上传";
            return (
              <button
                key={asset.id}
                type="button"
                data-plus-menu-option="true"
                data-testid={`composer-library-option-${asset.id}`}
                onClick={() => {
                  onSelectLibraryFile?.({
                    id: asset.id,
                    name: asset.name,
                    url: asset.url ?? undefined,
                    containerPath: asset.containerPath ?? undefined,
                    mime: asset.mime ?? undefined,
                    source: asset.source,
                    sizeBytes: asset.sizeBytes ?? undefined,
                  });
                  onClose();
                }}
                className="flex w-full items-start gap-2 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-hover focus-visible:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              >
                <LazyBoundary
                  fallback={<span aria-hidden className="mt-0.5 size-6 shrink-0 rounded-md bg-hover" />}
                >
                  <LibraryFileTileLazy asset={asset} size="xs" showImageThumb className="mt-0.5" />
                </LazyBoundary>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-body font-medium text-fg">{asset.name}</span>
                  <span className="mt-0.5 flex items-center gap-1.5 text-micro text-faint">
                    <span>{sourceLabel}</span>
                    {sizeLabel && (
                      <>
                        <span aria-hidden>·</span>
                        <span>{sizeLabel}</span>
                      </>
                    )}
                  </span>
                </span>
                {active && (
                  <Check size={14} strokeWidth={2} aria-hidden className="mt-0.5 shrink-0 text-accent" />
                )}
              </button>
            );
          })}
      </div>
    </div>
  );
}
