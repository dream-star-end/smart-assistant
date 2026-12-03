import { Archive, Lock, MessageSquarePlus, Plus, SearchX, Sparkles, Store } from "lucide-react";
import { type FormEvent, lazy, useCallback, useEffect, useId, useMemo, useState } from "react";
import { api, apiErrorMessage, ApiError } from "../../lib/api";
import { CHAT_CREATE_TEMPLATES } from "../../lib/chatCreateTemplates";
import { ratesFromPublicModel, type ModelRates } from "../../lib/skillRunCost";
import type { AuthSession, MarketplaceMyAgent, SkillSummary } from "../../lib/types";
import { cn } from "../../lib/utils";
import { agentScopeLabels, normalizeAgentScope } from "../AgentScopePicker";
import { LazyBoundary } from "../ChunkErrorBoundary";
import {
  Alert,
  Button,
  EmptyState,
  Field,
  GroupHeading,
  IconButton,
  Input,
  ListSkeleton,
  Modal,
  PanelHeader,
  ProjectScopeSelect,
  Spinner,
  StatusDot,
  Textarea,
  Toolbar,
  useConfirm,
  useToast,
} from "../ui";
import { ProjectSkillOverlay } from "./ProjectSkillOverlay";
import {
  SkillBookCover,
  SkillDetailModal,
  resolveSkillTheme,
  type SkillCategoryKey,
} from "./SkillDetailModal";
import { SkillEditor, type WorkbenchTab } from "./SkillEditor";
import { SKILL_RUN_MODEL } from "./SkillOptPanel";
import { skillDisplayTitle } from "./skillDisplay";

const ContextArchiveDrawer = lazy(() =>
  import("./ContextArchiveDrawer").then((m) => ({ default: m.ContextArchiveDrawer })),
);

type CategoryPill = {
  id: string;
  label: string;
  kind: "all" | "source" | "category" | "tag";
  value: string;
  count: number;
};

const CATEGORY_ORDER: SkillCategoryKey[] = ["开发", "数据", "办公", "科研", "设计", "自动化", "系统"];

/** 从技能列表动态聚合高频分类与标签胶囊（只展示有命中技能的分类，避免出现空胶囊）。 */
function buildCategoryPills(skills: readonly SkillSummary[]): CategoryPill[] {
  const pills: CategoryPill[] = [
    { id: "all", label: "全部", kind: "all", value: "all", count: skills.length },
  ];

  const mineCount = skills.filter((sk) => sk.layer !== "hub").length;
  const hubCount = skills.filter((sk) => sk.layer === "hub").length;
  if (mineCount > 0 && hubCount > 0) {
    pills.push(
      { id: "source:mine", label: "自建", kind: "source", value: "mine", count: mineCount },
      { id: "source:hub", label: "市场安装", kind: "source", value: "hub", count: hubCount },
    );
  }

  // 统计语义分类频次（开发/数据/办公/科研/设计/自动化/系统）
  const catCounts = new Map<SkillCategoryKey, number>();
  const tagCounts = new Map<string, number>();
  for (const sk of skills) {
    const { category } = resolveSkillTheme(sk);
    if (category !== "通用") {
      catCounts.set(category, (catCounts.get(category) ?? 0) + 1);
    }
    const seenTags = new Set<string>();
    for (const rawTag of sk.tags ?? []) {
      const t = rawTag.trim();
      if (!t || seenTags.has(t.toLowerCase())) continue;
      seenTags.add(t.toLowerCase());
      tagCounts.set(t, (tagCounts.get(t) ?? 0) + 1);
    }
  }

  const usedLabels = new Set(pills.map((p) => p.label.toLowerCase()));
  const dynamicPills: CategoryPill[] = [];

  for (const cat of CATEGORY_ORDER) {
    const count = catCounts.get(cat) ?? 0;
    if (count > 0 && !usedLabels.has(cat.toLowerCase())) {
      usedLabels.add(cat.toLowerCase());
      dynamicPills.push({ id: `cat:${cat}`, label: cat, kind: "category", value: cat, count });
    }
  }

  // 补充高频自定义标签（按频次降序，最多补足至 7 个动态分类）
  const sortedTags = [...tagCounts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], "zh-CN"));
  for (const [tag, count] of sortedTags) {
    if (dynamicPills.length >= 7) break;
    if (usedLabels.has(tag.toLowerCase())) continue;
    usedLabels.add(tag.toLowerCase());
    dynamicPills.push({ id: `tag:${tag}`, label: tag, kind: "tag", value: tag, count });
  }

  return [...pills, ...dynamicPills];
}

export interface SkillsPanelProps {
  auth: AuthSession;
  /** panel = 管理中心抽屉传统双列态；workspace = Manus 2.0 宽画布 3 列实体书册封面网格态 */
  layout?: "panel" | "workspace";
  /** 市场入口(外层持有)。缺省时不渲染相关 CTA —— 与 ConnectorsTab 同约定。 */
  onOpenMarketplace?: () => void;
  /** 关管理中心 → 新会话 → 预填输入框(不自动发送)。缺省时不渲染「在对话中创建」。 */
  onAskInChat?: (text: string) => void;
  /** workspace 态受控搜索词（由顶栏搜索框驱动） */
  externalSearch?: string;
  onExternalSearchChange?: (value: string) => void;
  /** workspace 态「我的技能」筛选（all = 全部，mine = 仅自建技能） */
  sourceFilter?: "all" | "mine";
  onResetExternalFilters?: () => void;
  /** workspace 态受控「从零新建技能」弹层开关 */
  createModalOpen?: boolean;
  onCreateModalOpenChange?: (open: boolean) => void;
}

/**
 * 技能库：列出用户可用技能（经容器代理 /api/skills）。
 * 点击技能卡片先进入轻量 Manus 2.0 风格技能详情浮窗（SkillDetailModal），
 * 支持一键试用、查看文件树 + YAML/Markdown 阅读器、开关启停与导出下载；
 * 浮窗内直通完整技能工作台（SkillEditor：编辑 / 评测 / 训练优化 / 历史回滚），零功能损失。
 */
export function SkillsPanel({
  auth,
  layout = "panel",
  onOpenMarketplace,
  onAskInChat,
  externalSearch,
  onExternalSearchChange,
  sourceFilter = "all",
  onResetExternalFilters,
  createModalOpen,
  onCreateModalOpenChange,
}: SkillsPanelProps) {
  const isWorkspace = layout === "workspace";
  const [skills, setSkills] = useState<SkillSummary[] | null>(null);
  const [agents, setAgents] = useState<MarketplaceMyAgent[]>([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  const [internalFilter, setInternalFilter] = useState("");
  const [activeFilterId, setActiveFilterId] = useState<string>("all");
  const [rates, setRates] = useState<ModelRates | null>(null);
  const [archiveOpen, setArchiveOpen] = useState(false);
  const [internalCreateOpen, setInternalCreateOpen] = useState(false);
  const [archivingName, setArchivingName] = useState<string | null>(null);
  const [confirmDialog, confirmDialogEl] = useConfirm();
  const toast = useToast();

  const filter = externalSearch !== undefined ? externalSearch : internalFilter;
  const setFilter = useCallback(
    (next: string) => {
      if (onExternalSearchChange) onExternalSearchChange(next);
      else setInternalFilter(next);
    },
    [onExternalSearchChange],
  );

  const isCreateOpen = createModalOpen !== undefined ? createModalOpen : internalCreateOpen;
  const setCreateOpen = useCallback(
    (next: boolean) => {
      if (onCreateModalOpenChange) onCreateModalOpenChange(next);
      else setInternalCreateOpen(next);
    },
    [onCreateModalOpenChange],
  );

  // 训练/评测锁定模型的公开费率(成本估算与实报的数据源;拿不到就不给估算数字)。
  useEffect(() => {
    let alive = true;
    api
      .getPublicModels(auth)
      .then(({ models: ms }) => alive && setRates(ratesFromPublicModel(ms.find((m) => m.id === SKILL_RUN_MODEL))))
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [auth]);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setErr(null);
    Promise.all([api.listSkills(auth), api.listMyAgents(auth).catch(() => [] as MarketplaceMyAgent[])])
      .then(([s, a]) => {
        // 纵深防御：平台内置技能绝不展示。后端容器已 includePlatform:false 不返回平台技能；
        // 这里再过滤一道，万一后端回归也不会漏到 UI。
        if (alive) {
          setSkills(s.filter((sk) => sk.source !== "platform"));
          setAgents(
            a.length
              ? a
              : [{ id: "main", slug: "main", name: "全能助手", description: "", installed: true, isDefault: true }],
          );
        }
      })
      .catch((e) => {
        if (alive) setErr(apiErrorMessage(e, "加载技能失败"));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [auth, reload]);

  const remove = useCallback(
    async (sk: SkillSummary): Promise<boolean> => {
      const { title, caption } = skillDisplayTitle(sk);
      const ok = await confirmDialog({
        title: `删除技能「${title}」？`,
        body: caption
          ? `技能标识 ${caption}。删除后智能体将不再使用它，且无法恢复。`
          : "删除后智能体将不再使用它，且无法恢复。",
        confirmText: "删除",
        danger: true,
      });
      if (!ok) return false;
      try {
        await api.deleteSkill(auth, sk.name);
        setReload((n) => n + 1);
        toast(`已删除技能「${title}」`, "success");
        return true;
      } catch (e) {
        toast(apiErrorMessage(e, "删除失败"), "error");
        return false;
      }
    },
    [auth, confirmDialog, toast],
  );

  const categoryPills = useMemo(() => buildCategoryPills(skills ?? []), [skills]);

  // 当前选中分类若因技能删改消失则回退「全部」
  const effectiveFilterId = useMemo(
    () => (categoryPills.some((p) => p.id === activeFilterId) ? activeFilterId : "all"),
    [categoryPills, activeFilterId],
  );

  const activePill = useMemo(
    () => categoryPills.find((p) => p.id === effectiveFilterId) ?? categoryPills[0],
    [categoryPills, effectiveFilterId],
  );

  // 过滤：外部「我的技能」+ 分类胶囊 + 名称/描述/标签搜索（本地即时过滤，不发请求）。
  const q = filter.trim().toLowerCase();
  const visible = useMemo(
    () =>
      (skills ?? []).filter((sk) => {
        if (sourceFilter === "mine" && sk.layer === "hub") return false;
        if (activePill && activePill.kind !== "all") {
          if (activePill.kind === "source") {
            if (activePill.value === "mine" && sk.layer === "hub") return false;
            if (activePill.value === "hub" && sk.layer !== "hub") return false;
          } else if (activePill.kind === "category") {
            if (resolveSkillTheme(sk).category !== activePill.value) return false;
          } else if (activePill.kind === "tag") {
            const target = activePill.value.toLowerCase();
            if (!(sk.tags ?? []).some((t) => t.trim().toLowerCase() === target)) return false;
          }
        }
        return (
          !q ||
          sk.name.toLowerCase().includes(q) ||
          (sk.description ?? "").toLowerCase().includes(q) ||
          (sk.tags ?? []).some((t) => t.toLowerCase().includes(q))
        );
      }),
    [skills, q, activePill, sourceFilter],
  );

  // 来源分组：自建在前、市场安装在后。全部态且两组都非空时出组头（panel 态保留传统分组）。
  const mine = visible.filter((sk) => sk.layer !== "hub");
  const hub = visible.filter((sk) => sk.layer === "hub");
  const grouped = !isWorkspace && effectiveFilterId === "all" && mine.length > 0 && hub.length > 0;

  const total = skills?.length ?? 0;
  const isFiltered = Boolean(q) || effectiveFilterId !== "all" || sourceFilter === "mine";
  const countLabel = isFiltered ? `${visible.length} / ${total}` : null;

  const archive = useCallback(
    async (sk: SkillSummary) => {
      if (archivingName || typeof api.archiveSkill !== "function") return;
      const { title } = skillDisplayTitle(sk);
      setArchivingName(sk.name);
      try {
        await api.archiveSkill(auth, sk.name, "manual_archive");
        setReload((n) => n + 1);
        toast(`已收纳技能「${title}」，随时可在已收纳记录恢复`, "success");
      } catch (e) {
        toast(apiErrorMessage(e, "归档失败"), "error");
      } finally {
        setArchivingName(null);
      }
    },
    [archivingName, auth, toast],
  );

  const renderRow = (sk: SkillSummary) => (
    <SkillRow
      key={sk.name}
      auth={auth}
      skill={sk}
      agents={agents}
      rates={rates}
      layout={layout}
      archiving={archivingName === sk.name}
      onAskInChat={onAskInChat}
      onArchive={sk.writable ? () => void archive(sk) : undefined}
      onDelete={() => remove(sk)}
      onChanged={() => setReload((n) => n + 1)}
    />
  );

  return (
    <div className="flex flex-col">
      {confirmDialogEl}
      {!isWorkspace && (
        <PanelHeader
          title="技能"
          hint="完成复杂任务后智能体会把流程沉淀成可复用技能；也可从市场安装。"
          action={
            <div className="flex items-center gap-1">
              {onAskInChat && (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => onAskInChat(CHAT_CREATE_TEMPLATES.skill)}
                  className="oc-btn-tactile gap-1 rounded-lg px-2.5 text-fg hover:bg-hover"
                >
                  <Plus size={14} strokeWidth={1.85} aria-hidden="true" /> 新建
                </Button>
              )}
              <Button
                size="sm"
                variant="ghost"
                onClick={() => setArchiveOpen(true)}
                className="oc-btn-tactile gap-1.5 rounded-lg px-2.5 text-muted hover:text-fg"
              >
                <Archive size={14} strokeWidth={1.75} aria-hidden="true" /> 已收纳记录
              </Button>
              {onOpenMarketplace && (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={onOpenMarketplace}
                  className="oc-btn-tactile gap-1.5 rounded-lg px-2.5 text-muted hover:text-fg"
                >
                  <Store size={14} strokeWidth={1.75} aria-hidden="true" /> 市场
                </Button>
              )}
            </div>
          }
        />
      )}

      {isWorkspace ? (
        <div className="[&>section]:mx-0 [&>section]:mb-4">
          <ProjectSkillOverlay auth={auth} agents={agents} />
        </div>
      ) : (
        <ProjectSkillOverlay auth={auth} agents={agents} />
      )}

      {/* 顶层 Alert 只承载「整表加载失败」。单行操作的失败走 Toast / 行内。 */}
      {err && (
        <div className={cn(isWorkspace ? "pb-3" : "px-4 pb-2")}>
          <Alert
            tone="danger"
            density="compact"
            action={
              skills === null ? (
                <Button size="sm" variant="secondary" onClick={() => setReload((n) => n + 1)}>
                  重试
                </Button>
              ) : undefined
            }
          >
            {err}
          </Alert>
        </div>
      )}
      {loading ? (
        <div className={cn(isWorkspace ? "pb-4" : "px-4 pb-4")}>
          {isWorkspace ? (
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
              {[0, 1, 2, 3, 4, 5].map((i) => (
                <div
                  key={i}
                  className="h-[296px] animate-pulse rounded-2xl border border-border bg-surface/80"
                />
              ))}
            </div>
          ) : (
            <ListSkeleton rows={4} />
          )}
        </div>
      ) : err && skills === null ? null : !skills || skills.length === 0 ? (
        <div className={cn(isWorkspace && "rounded-2xl border border-border bg-surface py-6")}>
          <EmptyState
            icon={Sparkles}
            title="还没有技能"
            hint="技能是智能体可以反复用的做事方法。做完一件事后，对它说「把这个流程存成技能」就会自动存下来；也可以现在就在对话里做一个，或从市场装现成的。"
            action={
              onAskInChat || onOpenMarketplace || isWorkspace ? (
                <div className="flex flex-wrap items-center gap-2">
                  {onAskInChat && (
                    <Button variant="primary" size="sm" onClick={() => onAskInChat(CHAT_CREATE_TEMPLATES.skill)}>
                      <MessageSquarePlus size={14} aria-hidden="true" /> 在对话中创建技能
                    </Button>
                  )}
                  {isWorkspace && (
                    <Button variant="secondary" size="sm" onClick={() => setCreateOpen(true)}>
                      <Plus size={14} aria-hidden="true" /> 从零新建技能
                    </Button>
                  )}
                  {onOpenMarketplace && (
                    <Button variant={onAskInChat ? "secondary" : "primary"} size="sm" onClick={onOpenMarketplace}>
                      <Store size={14} aria-hidden="true" /> 去市场安装技能
                    </Button>
                  )}
                </div>
              ) : undefined
            }
          />
        </div>
      ) : (
        <>
          {!isWorkspace && (
            <Toolbar
              search={filter}
              onSearchChange={setFilter}
              searchPlaceholder={`搜索 ${total} 个技能`}
              debounceMs={120}
              sticky={false}
              className="flex-nowrap border-b-0 bg-transparent px-4 pb-2.5 pt-1 [&_input]:rounded-xl"
              actions={
                countLabel ? (
                  <span className="oc-badge-craft inline-flex items-center whitespace-nowrap rounded-full bg-accent-soft px-2.5 py-0.5 text-caption font-medium tabular-nums text-accent">
                    {countLabel}
                  </span>
                ) : undefined
              }
            />
          )}

          {isWorkspace ? (
            <div className="mb-5 flex flex-wrap items-center justify-between gap-x-3 gap-y-2.5">
              <div
                className="flex min-w-0 flex-wrap items-center gap-1"
                role="group"
                aria-label="技能分类筛选"
              >
                {categoryPills.map((pill) => {
                  const active = effectiveFilterId === pill.id;
                  return (
                    <button
                      key={pill.id}
                      type="button"
                      aria-pressed={active}
                      onClick={() => setActiveFilterId(pill.id)}
                      className={cn(
                        "oc-btn-tactile min-h-8 rounded-lg px-3 py-1 text-body outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11",
                        active
                          ? "bg-sidebar-active font-medium text-fg"
                          : "text-muted hover:bg-hover hover:text-fg",
                      )}
                    >
                      {pill.label}
                    </button>
                  );
                })}
              </div>
              <div className="flex shrink-0 flex-wrap items-center gap-2">
                {countLabel && (
                  <span className="inline-flex items-center whitespace-nowrap rounded-full bg-hover px-2.5 py-0.5 text-caption font-medium tabular-nums text-muted">
                    {countLabel}
                  </span>
                )}
                <div className="flex h-8 items-center gap-1 rounded-lg border border-border/80 bg-surface px-2 text-caption text-muted">
                  <span className="shrink-0 text-faint">项目</span>
                  <ProjectScopeSelect
                    id="workspace-skills-scope-select"
                    className="w-auto min-w-0 max-w-[140px]"
                  />
                </div>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => setArchiveOpen(true)}
                  className="oc-btn-tactile h-8 gap-1.5 rounded-lg px-2.5 text-caption text-muted hover:text-fg [@media(hover:none)]:min-h-11"
                >
                  <Archive size={13} strokeWidth={1.75} aria-hidden="true" />
                  已收纳
                </Button>
              </div>
            </div>
          ) : (
            categoryPills.length > 1 && (
              <div
                className="flex flex-wrap items-center gap-1 px-4 pb-3.5"
                role="group"
                aria-label="技能分类筛选"
              >
                {categoryPills.map((pill) => {
                  const active = effectiveFilterId === pill.id;
                  return (
                    <button
                      key={pill.id}
                      type="button"
                      aria-pressed={active}
                      onClick={() => setActiveFilterId(pill.id)}
                      className={cn(
                        "oc-btn-tactile rounded-lg px-2.5 py-1 text-meta outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring",
                        active
                          ? "bg-sidebar-active font-medium text-fg"
                          : "text-muted hover:bg-hover hover:text-fg",
                      )}
                    >
                      {pill.label}
                    </button>
                  );
                })}
              </div>
            )
          )}

          {visible.length === 0 ? (
            <div className={cn(isWorkspace && "rounded-2xl border border-border bg-surface py-6")}>
              <EmptyState
                icon={SearchX}
                title="没有匹配的技能"
                hint={
                  filter.trim()
                    ? `没有名称、描述或标签包含「${filter.trim()}」的技能。`
                    : sourceFilter === "mine"
                      ? "你还没有自建技能，可以点击右上角「新建」创建一个。"
                      : "当前分类下暂无技能。"
                }
                action={
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => {
                      setFilter("");
                      setActiveFilterId("all");
                      onResetExternalFilters?.();
                    }}
                  >
                    清除筛选
                  </Button>
                }
              />
            </div>
          ) : isWorkspace ? (
            <ul
              data-testid="skills-workspace-grid"
              className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3"
            >
              {visible.map(renderRow)}
            </ul>
          ) : grouped ? (
            <div className="flex flex-col gap-7 px-4 pb-4">
              <section>
                <GroupHeading title="自建" count={mine.length} />
                <ul className="grid grid-cols-1 gap-3 md:grid-cols-2">{mine.map(renderRow)}</ul>
              </section>
              <section>
                <GroupHeading title="市场安装" count={hub.length} />
                <ul className="grid grid-cols-1 gap-3 md:grid-cols-2">{hub.map(renderRow)}</ul>
              </section>
            </div>
          ) : (
            <div className="px-4 pb-4">
              <ul className="grid grid-cols-1 gap-3 md:grid-cols-2">{visible.map(renderRow)}</ul>
            </div>
          )}
        </>
      )}
      {archiveOpen && (
        <LazyBoundary fallback={null}>
          <ContextArchiveDrawer
            open={archiveOpen}
            onOpenChange={setArchiveOpen}
            auth={auth}
            agentId={agents[0]?.id ?? "main"}
            initialTab="skills"
            onRestored={() => setReload((n) => n + 1)}
          />
        </LazyBoundary>
      )}
      {isCreateOpen && (
        <CreateSkillModal
          auth={auth}
          open={isCreateOpen}
          onClose={() => setCreateOpen(false)}
          onCreated={() => {
            setCreateOpen(false);
            setReload((n) => n + 1);
          }}
        />
      )}
    </div>
  );
}

/** 元信息行最多露出的标签数,其余折成「+N」。 */
const META_TAGS = 2;

/** MetaLine 的同款样式(MetaLine 渲染 <div>,而行在 <button> 里只能放短语内容,故用 <span> 复刻)。 */
const META_CLASS = "oc-meta flex min-w-0 items-center gap-x-1.5 gap-y-0.5 text-meta tabular-nums text-faint";

/**
 * 技能卡片：点击卡片打开 Manus 2.0 风格技能详情浮窗（SkillDetailModal），
 * 在浮窗内可一键试用、切换文件树/YAML/Markdown 阅读器或进入完整技能工作台（SkillEditor）。
 */
function SkillRow({
  auth,
  skill,
  agents,
  rates,
  layout = "panel",
  archiving = false,
  onAskInChat,
  onArchive,
  onDelete,
  onChanged,
}: {
  auth: AuthSession;
  skill: SkillSummary;
  agents: MarketplaceMyAgent[];
  rates: ModelRates | null;
  layout?: "panel" | "workspace";
  archiving?: boolean;
  onAskInChat?: (text: string) => void;
  onArchive?: () => void;
  onDelete: () => Promise<boolean>;
  onChanged: () => void;
}) {
  const [detailOpen, setDetailOpen] = useState(false);
  const [editorState, setEditorState] = useState<{ open: boolean; tab: WorkbenchTab }>({
    open: false,
    tab: "body",
  });
  const descId = `${useId()}-desc`;
  const isHub = skill.layer === "hub";
  const display = skillDisplayTitle(skill);
  const theme = resolveSkillTheme(skill);
  const ThemeIcon = theme.icon;
  const tags = skill.tags ?? [];
  const enabled = normalizeAgentScope(skill.agentIds).length > 0;
  const scope = agentScopeLabels(skill.agentIds, agents);
  const scopeLabel =
    scope.length === 0
      ? "暂未启用"
      : scope.length <= 2
        ? scope.join("、")
        : `${scope.slice(0, 2).join("、")} 等 ${scope.length} 个`;

  return (
    <li
      data-skill-card={layout}
      className={cn(
        "oc-manus-skill-card group relative flex flex-col justify-between overflow-hidden",
        layout === "workspace" && "bg-surface",
      )}
    >
      {layout === "workspace" ? (
        <button
          type="button"
          onClick={() => setDetailOpen(true)}
          aria-haspopup="dialog"
          aria-label={`${skill.writable ? "打开" : "查看"} ${display.title}`}
          aria-describedby={descId}
          className="flex w-full min-w-0 flex-1 flex-col text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          {/* 上半区：暖灰柔底展示台 + 居中实体书册感技能封面（对标 Manus 2.0 04b-skills-list.png） */}
          <span className="relative flex h-[176px] w-full items-center justify-center border-b border-border/60 bg-bg/85 px-6 py-4 dark:bg-bg/60">
            <SkillBookCover title={display.title} theme={theme} size="card" />
          </span>

          {/* 下半区：纯白卡片正文（标题 + 2 行描述 + 来源/分类小胶囊 + 状态与作用范围） */}
          <span id={descId} className="flex min-w-0 flex-1 flex-col gap-2 bg-surface px-4 pb-4 pt-3.5">
            <span className="flex min-w-0 items-center gap-2">
              <span
                data-skill-title=""
                className="min-w-0 flex-1 truncate text-section font-semibold leading-5 tracking-tight text-fg"
              >
                {display.title}
              </span>
              <span
                aria-hidden="true"
                title={enabled ? "已启用" : "暂未启用"}
                className="inline-flex shrink-0 items-center"
              >
                <StatusDot tone={enabled ? "success" : "neutral"} />
              </span>
              {skill.writable === false && (
                <Lock size={13} strokeWidth={1.75} className="shrink-0 text-faint" aria-hidden="true" />
              )}
            </span>

            <span
              data-skill-desc=""
              className="line-clamp-2 min-h-[2.25rem] text-meta leading-relaxed text-muted"
            >
              {display.rest || skill.description || "点击查看技能规范、文件目录与示例指令。"}
            </span>

            {/* 来源 / 分类 / 标签小胶囊 */}
            <span className="mt-0.5 flex flex-wrap items-center gap-1.5">
              <span className="inline-flex items-center rounded-md bg-hover px-2 py-0.5 text-caption font-medium text-muted">
                {isHub ? "市场" : "自建"}
              </span>
              {theme.category !== "通用" && !tags.includes(theme.category) && (
                <span className="inline-flex items-center rounded-md bg-hover px-2 py-0.5 text-caption font-medium text-muted">
                  {theme.category}
                </span>
              )}
              {tags.slice(0, META_TAGS).map((t) => (
                <span
                  key={t}
                  className="inline-flex items-center rounded-md bg-hover px-2 py-0.5 text-caption font-medium text-muted"
                >
                  {t}
                </span>
              ))}
              {tags.length > META_TAGS && (
                <span className="text-caption tabular-nums text-faint">+{tags.length - META_TAGS}</span>
              )}
            </span>

            {/* 底部轻元信息：启停与作用智能体 + 30天使用 */}
            <span
              data-skill-meta=""
              className={cn(META_CLASS, "mt-auto flex-nowrap overflow-hidden whitespace-nowrap pt-1.5")}
            >
              <span className="min-w-0 truncate">{scopeLabel}</span>
              {typeof skill.useCount30d === "number" && skill.useCount30d > 0 && (
                <span className="shrink-0 tabular-nums">近30天 {skill.useCount30d} 次</span>
              )}
              {skill.writable === false && <span className="shrink-0">只读</span>}
            </span>
          </span>
        </button>
      ) : (
        <button
          type="button"
          onClick={() => setDetailOpen(true)}
          aria-haspopup="dialog"
          aria-label={`${skill.writable ? "打开" : "查看"} ${display.title}`}
          aria-describedby={descId}
          className="flex min-h-32 w-full min-w-0 flex-1 flex-col gap-2.5 rounded-2xl p-4 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          <span className={cn("flex w-full min-w-0 items-center gap-2.5", onArchive && "pr-8")}>
            <span
              aria-hidden="true"
              className={cn(
                "flex size-8 shrink-0 items-center justify-center rounded-lg",
                theme.badgeClass,
              )}
            >
              <ThemeIcon size={15} strokeWidth={1.8} />
            </span>
            <span
              data-skill-title=""
              className="min-w-0 flex-1 truncate text-section font-medium leading-5 tracking-tight text-fg"
            >
              {display.title}
            </span>
            <span aria-hidden="true" title={enabled ? "已启用" : "暂未启用"} className="inline-flex shrink-0 items-center">
              <StatusDot tone={enabled ? "success" : "neutral"} />
            </span>
            {skill.writable === false && (
              <Lock size={13} strokeWidth={1.75} className="shrink-0 text-faint" aria-hidden="true" />
            )}
          </span>
          <span id={descId} className="flex min-w-0 flex-1 flex-col justify-between gap-3">
            {display.rest && (
              <span
                data-skill-desc=""
                className="line-clamp-2 text-meta leading-relaxed text-muted md:line-clamp-1"
              >
                {display.rest}
              </span>
            )}
            <span
              data-skill-meta=""
              className={cn(META_CLASS, "mt-auto flex-nowrap overflow-hidden whitespace-nowrap pt-1")}
            >
              <span className="shrink-0">{isHub ? "市场" : "自建"}</span>
              {skill.writable === false && <span className="shrink-0">只读</span>}
              {typeof skill.useCount30d === "number" && skill.useCount30d > 0 && (
                <span className="shrink-0 tabular-nums">近30天 {skill.useCount30d} 次</span>
              )}
              <span className="min-w-0 truncate">{scopeLabel}</span>
              {tags.length > 0 && (
                <span className="shrink-0">
                  {tags
                    .slice(0, META_TAGS)
                    .map((t) => `#${t}`)
                    .join(" ")}
                  {tags.length > META_TAGS && ` +${tags.length - META_TAGS}`}
                </span>
              )}
            </span>
          </span>
        </button>
      )}
      {onArchive && (
        <div
          className={cn(
            "absolute right-2.5 top-2.5",
            layout === "workspace" &&
              "opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100",
          )}
        >
          <IconButton
            size="sm"
            aria-label={`归档技能 ${display.title}`}
            title="移入已收纳记录（随时可恢复）"
            disabled={archiving}
            className={cn(
              "oc-icon-btn-tactile shrink-0 text-faint hover:text-fg",
              layout === "workspace" && "bg-surface/90 shadow-xs backdrop-blur-xs",
            )}
            onClick={(e) => {
              e.stopPropagation();
              onArchive();
            }}
          >
            {archiving ? <Spinner size={13} /> : <Archive size={14} strokeWidth={1.75} aria-hidden="true" />}
          </IconButton>
        </div>
      )}
      {detailOpen && (
        <SkillDetailModal
          auth={auth}
          skill={skill}
          agents={agents}
          open={detailOpen}
          onClose={() => setDetailOpen(false)}
          onChanged={onChanged}
          onAskInChat={onAskInChat}
          onOpenEditor={(tab = "body") => {
            setDetailOpen(false);
            setEditorState({ open: true, tab });
          }}
          onArchive={onArchive}
          archiving={archiving}
          onDelete={skill.writable ? onDelete : undefined}
        />
      )}
      {editorState.open && (
        <SkillEditor
          auth={auth}
          skillName={skill.name}
          displayTitle={display.title}
          open={editorState.open}
          initialTab={editorState.tab}
          rates={rates}
          onClose={() => setEditorState((prev) => ({ ...prev, open: false }))}
          onChanged={onChanged}
          onDelete={skill.writable ? onDelete : undefined}
        />
      )}
    </li>
  );
}

/** 从零新建技能弹窗（直连真实 PUT /api/skills/:name createOnly）。 */
function CreateSkillModal({
  auth,
  open,
  onClose,
  onCreated,
}: {
  auth: AuthSession;
  open: boolean;
  onClose: () => void;
  onCreated: () => void;
}) {
  const toast = useToast();
  const [slug, setSlug] = useState("");
  const [description, setDescription] = useState("");
  const [tagsRaw, setTagsRaw] = useState("");
  const [body, setBody] = useState(
    "# 技能名称\n\n## 适用场景\n当用户需要完成某类固定流程时使用。\n\n## 执行步骤\n1. 先确认输入目标与约束条件。\n2. 按约定结构输出结果并自检。\n",
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const normalizedSlug = slug.trim();
  const slugValid = /^[a-z0-9][a-z0-9-_]{1,62}$/.test(normalizedSlug);
  const canSubmit = slugValid && description.trim().length > 0 && body.trim().length > 0 && !busy;

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!canSubmit) return;
    setBusy(true);
    setError(null);
    const tags = tagsRaw
      .split(/[,，、\s]+/)
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 8);
    try {
      await api.createSkill(auth, normalizedSlug, {
        description: description.trim(),
        body: body.trim(),
        ...(tags.length > 0 ? { tags } : {}),
      });
      toast(`已创建技能「${normalizedSlug}」`, "success");
      onCreated();
    } catch (err) {
      if (err instanceof ApiError && err.status === 412) {
        setError(`技能标识「${normalizedSlug}」已存在，请换一个名称。`);
      } else {
        setError(apiErrorMessage(err, "创建技能失败"));
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={open}
      onOpenChange={(next) => {
        if (!next && !busy) onClose();
      }}
      title="从零新建技能"
      description="创建一个保存在你个人容器中的 SKILL.md 技能，创建后可继续在工作台中补充脚本与评测用例。"
      size="lg"
    >
      <form onSubmit={(e) => void handleSubmit(e)} className="flex flex-col gap-3.5">
        <fieldset disabled={busy} className="flex flex-col gap-3.5">
          <Field
            label="技能标识（Slug）"
            required
            hint="小写字母、数字、连字符或下划线（如 weekly-report）"
            error={slug.trim().length > 0 && !slugValid ? "请输入 2~63 位小写字母、数字或连字符" : undefined}
          >
            <Input
              value={slug}
              onChange={(e) => setSlug(e.target.value)}
              placeholder="weekly-report"
              className="font-mono"
            />
          </Field>
          <Field label="技能简介" required hint="智能体会在对话里根据这段简介判断是否触发该技能">
            <Input
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="整理本周工作进展并输出结构化周报时使用。"
            />
          </Field>
          <Field label="标签（可选）" hint="用逗号或空格分隔，例如：办公, 周报">
            <Input
              value={tagsRaw}
              onChange={(e) => setTagsRaw(e.target.value)}
              placeholder="办公, 周报"
            />
          </Field>
          <Field label="技能指令（Markdown）" required>
            <Textarea
              rows={7}
              value={body}
              onChange={(e) => setBody(e.target.value)}
              className="resize-y font-mono"
            />
          </Field>
        </fieldset>

        {error && (
          <Alert tone="danger" density="compact" onDismiss={() => setError(null)}>
            {error}
          </Alert>
        )}

        <div className="flex items-center justify-end gap-2 pt-1">
          <Button variant="ghost" size="sm" onClick={onClose} disabled={busy}>
            取消
          </Button>
          <Button type="submit" variant="primary" size="sm" loading={busy} disabled={!canSubmit}>
            创建技能
          </Button>
        </div>
      </form>
    </Modal>
  );
}
