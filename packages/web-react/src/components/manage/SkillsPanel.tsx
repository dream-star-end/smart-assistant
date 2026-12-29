import { Archive, Lock, MessageSquarePlus, Plus, SearchX, Sparkles, Store, Upload } from "lucide-react";
import { type ChangeEvent, type FormEvent, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { useHorizontalScrollFade } from "../../hooks/useHorizontalScrollFade";
import { useUnsavedChangesGuard } from "../../hooks/useUnsavedChangesGuard";
import { api, apiErrorMessage } from "../../lib/api";
import { CHAT_CREATE_TEMPLATES } from "../../lib/chatCreateTemplates";
import { useDeveloperMode } from "../../lib/developerMode";
import {
  SKILL_STORE_CATEGORIES,
  resolveSkillCategory,
  type SkillStoreCategory,
} from "../../lib/skillCatalogMeta";
import { ratesFromPublicModel, type ModelRates } from "../../lib/skillRunCost";
import type { AuthSession, MarketplaceMyAgent, SkillSummary } from "../../lib/types";
import { cn } from "../../lib/utils";
import { agentScopeLabels, normalizeAgentScope } from "../AgentScopePicker";
import { LazyBoundary } from "../ChunkErrorBoundary";
import { createRetryableLazy } from "../ui/retryableLazy";
import { notifySkillsCatalogChanged } from "../../lib/composerSkillsHelper";
import {
  Alert,
  Button,
  buttonVariants,
  EmptyState,
  Field,
  GroupHeading,
  IconButton,
  Input,
  ListSkeleton,
  Modal,
  PanelHeader,
  Spinner,
  StatusDot,
  Textarea,
  Toolbar,
  useConfirm,
  useToast,
} from "../ui";
import {
  SkillAppIcon,
  SkillDetailModal,
  splitYamlFrontmatter,
} from "./SkillDetailModal";
import { SkillEditor, type WorkbenchTab } from "./SkillEditor";
import { SKILL_RUN_MODEL } from "./SkillOptPanel";
import {
  MAX_SKILL_DESCRIPTION_LENGTH,
  formatSkillErrorMessage,
  skillDisplayTitle,
  skillHeading,
  validateSkillDescription,
} from "../../lib/skillDisplay";

const ContextArchiveDrawer = createRetryableLazy(() =>
  import("./ContextArchiveDrawer").then((m) => ({ default: m.ContextArchiveDrawer })),
);

type CategoryPill = {
  id: string;
  label: string;
  kind: "all" | "source" | "category" | "tag";
  value: string;
  count: number;
};

/** 从技能列表动态聚合消费级分类与标签胶囊（只展示有命中技能的分类，避免出现空胶囊）。 */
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

  const catCounts = new Map<SkillStoreCategory, number>();
  const tagCounts = new Map<string, number>();
  for (const sk of skills) {
    const category = resolveSkillCategory(sk);
    catCounts.set(category, (catCounts.get(category) ?? 0) + 1);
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

  for (const cat of SKILL_STORE_CATEGORIES) {
    const count = catCounts.get(cat) ?? 0;
    if (count > 0 && !usedLabels.has(cat.toLowerCase())) {
      usedLabels.add(cat.toLowerCase());
      dynamicPills.push({ id: `cat:${cat}`, label: cat, kind: "category", value: cat, count });
    }
  }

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
  /** panel = 管理中心抽屉传统双列态；workspace = 宽画布极简消费级圆角卡片态 */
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
 * 技能库（兼容 panel 管理抽屉态与 workspace 态）：
 * - 升级为定制 WebP App 图标（失败自动回落精致矢量徽章）；
 * - 点击技能卡片进入消费级详情弹窗（SkillDetailModal），直通完整技能工作台（SkillEditor）与高级适用专家配置。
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
          ? `技能标识 ${caption}。删除后专家将不再使用它，且无法恢复。`
          : "删除后专家将不再使用它，且无法恢复。",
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
        toast(apiErrorMessage(e, "删除失败", "toast"), "error");
        return false;
      }
    },
    [auth, confirmDialog, toast],
  );

  const categoryPills = useMemo(() => buildCategoryPills(skills ?? []), [skills]);

  const effectiveFilterId = useMemo(
    () => (categoryPills.some((p) => p.id === activeFilterId) ? activeFilterId : "all"),
    [categoryPills, activeFilterId],
  );

  const activePill = useMemo(
    () => categoryPills.find((p) => p.id === effectiveFilterId) ?? categoryPills[0],
    [categoryPills, effectiveFilterId],
  );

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
            if (resolveSkillCategory(sk) !== activePill.value) return false;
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

  const mine = visible.filter((sk) => sk.layer !== "hub");
  const hub = visible.filter((sk) => sk.layer === "hub");
  const grouped = !isWorkspace && effectiveFilterId === "all" && mine.length > 0 && hub.length > 0;

  const total = skills?.length ?? 0;
  const isFiltered = Boolean(q) || effectiveFilterId !== "all" || sourceFilter === "mine";
  const countLabel = isFiltered ? `${visible.length} / ${total}` : null;
  const categoryFade = useHorizontalScrollFade<HTMLDivElement>(
    categoryPills.map((p) => `${p.id}:${p.label}`).join("|"),
  );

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
        toast(apiErrorMessage(e, "归档失败", "toast"), "error");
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
          hint="完成复杂任务后助手会把流程沉淀成可复用技能；也可从社区市场一键安装。"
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
            <div className="grid grid-cols-1 gap-3.5 md:grid-cols-2">
              {[0, 1, 2, 3].map((i) => (
                <div
                  key={i}
                  className="h-[104px] animate-pulse rounded-2xl border border-border bg-surface/80"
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
            hint="技能是专家可以反复用的做事方法。做完一件事后，对它说「把这个流程存成技能」就会自动存下来；也可以现在就在对话里做一个，或从市场装现成的。"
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
            <div className="mb-4 flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
              <div
                ref={categoryFade.ref}
                data-scroll-fade={categoryFade.edge}
                onScroll={categoryFade.syncEdge}
                style={categoryFade.maskStyle}
                className="no-scrollbar flex min-w-0 max-w-full flex-nowrap items-center gap-1 overflow-x-auto overscroll-x-contain sm:flex-wrap sm:overflow-visible"
                role="group"
                aria-label="技能分类筛选"
              >
                {categoryPills.map((pill) => {
                  const active = effectiveFilterId === pill.id;
                  return (
                    <button
                      key={pill.id}
                      type="button"
                      data-active={active ? "true" : undefined}
                      aria-pressed={active}
                      onClick={() => setActiveFilterId(pill.id)}
                      className="oc-skill-cat-pill outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-10"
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
              className="grid grid-cols-1 gap-3.5 md:grid-cols-2"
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
          onAskInChat={onAskInChat}
          onCreated={() => {
            setCreateOpen(false);
            setReload((n) => n + 1);
          }}
        />
      )}
    </div>
  );
}

const META_TAGS = 2;
const META_CLASS = "oc-meta flex min-w-0 items-center gap-x-1.5 gap-y-0.5 text-meta tabular-nums text-faint";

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
  const storeCategory = resolveSkillCategory(skill);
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
      data-interactive="true"
      className={cn(
        "group relative flex flex-col justify-between overflow-hidden",
        layout === "workspace" ? "oc-skill-store-card" : "oc-manus-skill-card",
      )}
    >
      {layout === "workspace" ? (
        <button
          type="button"
          onClick={() => setDetailOpen(true)}
          aria-haspopup="dialog"
          aria-label={`${skill.writable ? "打开" : "查看"} ${display.title}`}
          aria-describedby={descId}
          className="flex w-full min-w-0 flex-1 items-center gap-3.5 rounded-2xl p-4 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          <SkillAppIcon skill={skill} size="md" />
          <span className={cn("flex min-w-0 flex-1 flex-col gap-1", onArchive && "pr-7")}>
            <span className="flex min-w-0 items-center gap-1.5">
              <span
                data-skill-title=""
                className="min-w-0 flex-1 truncate text-title font-semibold leading-snug tracking-tight text-fg"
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
                <Lock size={12.5} strokeWidth={1.75} className="shrink-0 text-faint" aria-hidden="true" />
              )}
            </span>
            <span
              id={descId}
              data-skill-desc=""
              className="line-clamp-2 text-meta leading-relaxed text-muted"
            >
              {display.rest || skill.description || "点击查看技能介绍、适用领域与示例指令。"}
            </span>
            <span
              data-skill-meta=""
              className="mt-0.5 flex min-w-0 items-center gap-1.5 text-caption tabular-nums text-faint"
            >
              <span className="shrink-0">{isHub ? "市场" : "自建"}</span>
              <span aria-hidden="true">·</span>
              <span className="shrink-0">{storeCategory}</span>
              {typeof skill.useCount30d === "number" && skill.useCount30d > 0 && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="shrink-0">近30天 {skill.useCount30d} 次</span>
                </>
              )}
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
            <SkillAppIcon skill={skill} size="sm" />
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
            "absolute right-3 top-3",
            layout === "workspace" &&
              "opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100",
          )}
        >
          <IconButton
            size="sm"
            aria-label={`归档技能 ${display.title}`}
            title="移入已收纳记录（随时可恢复）"
            disabled={archiving}
            className="oc-icon-btn-tactile shrink-0 text-faint hover:text-fg"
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

const VALID_SLUG_RE = /^[a-z0-9][a-z0-9-]{1,62}$/;

const SLUG_KEYWORD_MAP: ReadonlyArray<[RegExp, string]> = [
  [/周报/, "weekly-report"],
  [/日报/, "daily-report"],
  [/月报/, "monthly-report"],
  [/早报/, "morning-brief"],
  [/会议|纪要/, "meeting-notes"],
  [/翻译/, "translator"],
  [/总结|摘要/, "summarizer"],
  [/代码|编程|开发/, "code-helper"],
  [/测试|用例/, "test-helper"],
  [/财报|金融|股票/, "finance-analyst"],
  [/调研|研究|论文/, "research-assistant"],
  [/邮件/, "email-writer"],
  [/合同|法务/, "contract-review"],
  [/文案|写作/, "copywriter"],
  [/数据|分析|报表/, "data-analyst"],
  [/规划|计划/, "planner"],
  [/笔记|整理/, "notes-organizer"],
];

function shortStableHash(input: string): string {
  let h = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36).slice(0, 6).padStart(4, "0");
}

/** 将中文或英文展示名自动转换为符合后端 `VALID_SKILL_NAME_RE`（小写字母/数字/连字符）的合规 slug。 */
export function generateSlugFromDisplayName(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const ascii = trimmed
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (ascii.length >= 2 && VALID_SLUG_RE.test(ascii)) {
    return ascii.slice(0, 63).replace(/-+$/g, "");
  }
  for (const [pattern, slug] of SLUG_KEYWORD_MAP) {
    if (pattern.test(trimmed)) {
      return ascii ? `${slug}-${ascii}`.slice(0, 63).replace(/-+$/g, "") : slug;
    }
  }
  const prefix = ascii ? `${ascii}-` : "skill-";
  const candidate = `${prefix}${shortStableHash(trimmed)}`.slice(0, 63).replace(/-+$/g, "");
  return VALID_SLUG_RE.test(candidate) ? candidate : `skill-${shortStableHash(trimmed)}`;
}

/** 解析本地 SKILL.md（支持可选 YAML frontmatter 的 name/description/tags 与正文）。 */
export function parseSkillMarkdownFile(
  raw: string,
  fileName?: string,
): {
  name?: string;
  slug?: string;
  description?: string;
  tags: string[];
  body: string;
} {
  const { frontmatter, body } = splitYamlFrontmatter(raw);
  let name: string | undefined;
  let description: string | undefined;
  const tags: string[] = [];

  if (frontmatter !== null) {
    const lines = frontmatter.split(/\r?\n/);
    let i = 0;
    const stripQuotes = (v: string) => v.trim().replace(/^(['"])(.*)\1$/, "$2").trim();
    while (i < lines.length) {
      const line = lines[i] ?? "";
      const kv = /^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/.exec(line);
      if (!kv) {
        i += 1;
        continue;
      }
      const key = kv[1].toLowerCase();
      const val = kv[2].trim();
      if (key === "name") {
        if (val) name = stripQuotes(val);
        i += 1;
      } else if (key === "description") {
        if (val === "|" || val === ">" || val === "|-" || val === ">-") {
          const block: string[] = [];
          i += 1;
          while (i < lines.length && (/^\s+/.test(lines[i] ?? "") || !(lines[i] ?? "").trim())) {
            block.push((lines[i] ?? "").trim());
            i += 1;
          }
          const joined = block.filter(Boolean).join(" ").trim();
          if (joined) description = joined;
        } else {
          if (val) description = stripQuotes(val);
          i += 1;
        }
      } else if (key === "tags") {
        if (val.startsWith("[") && val.endsWith("]")) {
          const inner = val.slice(1, -1);
          for (const part of inner.split(/[,，]+/)) {
            const cleaned = stripQuotes(part);
            if (cleaned) tags.push(cleaned);
          }
          i += 1;
        } else if (val) {
          for (const part of val.split(/[,，、\s]+/)) {
            const cleaned = stripQuotes(part);
            if (cleaned) tags.push(cleaned);
          }
          i += 1;
        } else {
          i += 1;
          while (i < lines.length && /^\s*-\s+/.test(lines[i] ?? "")) {
            const item = stripQuotes((lines[i] ?? "").replace(/^\s*-\s+/, ""));
            if (item) tags.push(item);
            i += 1;
          }
        }
      } else {
        i += 1;
      }
    }
  }

  const trimmedBody = body.trim();
  let slug: string | undefined;
  if (name) {
    slug = VALID_SLUG_RE.test(name.trim().toLowerCase())
      ? name.trim().toLowerCase()
      : generateSlugFromDisplayName(name);
  } else if (fileName) {
    const baseName = fileName.replace(/\.(?:md|markdown|txt)$/i, "");
    if (baseName && baseName.toUpperCase() !== "SKILL") {
      slug = generateSlugFromDisplayName(baseName);
    }
  }
  if (!slug) {
    const h1 = skillHeading(trimmedBody);
    if (h1) slug = generateSlugFromDisplayName(h1);
  }

  return {
    name,
    slug,
    description,
    tags: Array.from(new Set(tags)).slice(0, 12),
    body: trimmedBody || raw.trim(),
  };
}

const DEFAULT_SKILL_BODY_TEMPLATE =
  "# 技能名称\n\n## 适用场景\n当用户需要完成某类固定流程时使用。\n\n## 执行步骤\n1. 先确认输入目标与约束条件。\n2. 按约定结构输出结果并自检。\n";

function readSkillFileText(file: File): Promise<string> {
  if (typeof file.text === "function") return file.text();
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.onerror = () => reject(reader.error ?? new Error("读取失败"));
    reader.readAsText(file);
  });
}

function CreateSkillImportBar({
  importFileInputId,
  developerMode,
  busy,
  importNotice,
  onDismissNotice,
  onImportFile,
}: {
  importFileInputId: string;
  developerMode: boolean;
  busy: boolean;
  importNotice: string | null;
  onDismissNotice: () => void;
  onImportFile: (e: ChangeEvent<HTMLInputElement>) => void;
}) {
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border/70 bg-surface/60 px-3 py-2">
        <span className="text-caption text-muted">
          {developerMode
            ? "已有现成的 SKILL.md 文档？可直接导入并自动识别字段"
            : "已有现成的技能说明文档？可直接导入并自动填充内容"}
        </span>
        <input
          id={importFileInputId}
          type="file"
          accept=".md,.markdown,text/markdown,text/plain"
          data-testid="import-skill-md-input"
          disabled={busy}
          tabIndex={-1}
          onChange={onImportFile}
          className="sr-only"
        />
        <label
          htmlFor={importFileInputId}
          data-testid="import-skill-md-btn"
          aria-disabled={busy || undefined}
          className={cn(
            buttonVariants({ variant: "secondary", size: "sm" }),
            "cursor-pointer max-md:min-h-11 [@media(hover:none)]:min-h-11",
            busy && "pointer-events-none opacity-50",
          )}
        >
          <Upload size={13} aria-hidden="true" />
          {developerMode ? "导入本地 SKILL.md" : "导入技能文件"}
        </label>
      </div>

      {importNotice && (
        <Alert tone="info" density="compact" onDismiss={onDismissNotice}>
          {importNotice}
        </Alert>
      )}
    </>
  );
}

function CreateSkillSlugField({
  developerMode,
  slug,
  normalizedSlug,
  slugValid,
  onSlugChange,
}: {
  developerMode: boolean;
  slug: string;
  normalizedSlug: string;
  slugValid: boolean;
  onSlugChange: (next: string) => void;
}) {
  const slugError =
    slug.trim().length > 0 && !slugValid ? "请输入 2~63 位小写字母、数字或连字符" : undefined;
  const input = (
    <Input
      value={slug}
      onChange={(e) => onSlugChange(e.target.value)}
      placeholder="weekly-report"
      className="font-mono"
    />
  );
  if (developerMode) {
    return (
      <Field
        label="技能标识（Slug）"
        required
        hint="小写字母、数字或连字符（如 weekly-report）"
        error={slugError}
      >
        {input}
      </Field>
    );
  }
  return (
    <details
      open={slug.trim().length > 0 && !slugValid}
      className="rounded-xl border border-border/70 bg-bg/45 px-3 py-2.5"
    >
      <summary className="cursor-pointer list-none text-caption font-medium text-muted select-none [&::-webkit-details-marker]:hidden">
        高级选项：自定义技能标识{normalizedSlug ? `（当前：${normalizedSlug}）` : "（按名称自动生成）"}
      </summary>
      <div className="mt-2.5 border-t border-border/50 pt-2.5">
        <Field
          label="技能标识"
          required
          hint="小写字母、数字或连字符（如 weekly-report）"
          error={slugError}
        >
          {input}
        </Field>
      </div>
    </details>
  );
}

/** 从零新建技能弹窗（直连真实 PUT /api/skills/:name createOnly；供 SkillsPanel 与 SkillsWorkspaceView 复用）。 */
export function CreateSkillModal({
  auth,
  open,
  onClose,
  onCreated,
  onAskInChat,
}: {
  auth: AuthSession;
  open: boolean;
  onClose: () => void;
  onCreated: (created?: { slug: string; description: string }) => void;
  onAskInChat?: (text: string) => void;
}) {
  const toast = useToast();
  const [developerMode] = useDeveloperMode();
  const [confirmDialog, confirmDialogEl] = useConfirm();
  const importFileInputId = useId();
  const [displayName, setDisplayName] = useState("");
  const [slug, setSlug] = useState("");
  const [slugManuallyEdited, setSlugManuallyEdited] = useState(false);
  const [description, setDescription] = useState("");
  const [tagsRaw, setTagsRaw] = useState("");
  const [body, setBody] = useState(DEFAULT_SKILL_BODY_TEMPLATE);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [importNotice, setImportNotice] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setDisplayName("");
    setSlug("");
    setSlugManuallyEdited(false);
    setDescription("");
    setTagsRaw("");
    setBody(DEFAULT_SKILL_BODY_TEMPLATE);
    setError(null);
    setImportNotice(null);
  }, [open]);

  const isDirty =
    open &&
    (displayName.trim().length > 0 ||
      slug.trim().length > 0 ||
      description.trim().length > 0 ||
      tagsRaw.trim().length > 0 ||
      body !== DEFAULT_SKILL_BODY_TEMPLATE);

  const guardClose = useUnsavedChangesGuard(isDirty, confirmDialog, {
    title: "放弃未保存的技能草稿？",
    body: "当前技能尚未创建，关闭后将丢失已填写内容。",
  });

  const handleRequestClose = () => {
    if (busy) return;
    void guardClose(onClose);
  };

  const normalizedSlug = slug.trim();
  const slugValid = VALID_SLUG_RE.test(normalizedSlug);
  const descValidation = validateSkillDescription(description);
  const canSubmit =
    slugValid && !descValidation.isEmpty && !descValidation.isTooLong && body.trim().length > 0 && !busy;

  const handleDisplayNameChange = (nextName: string) => {
    setDisplayName(nextName);
    if (!slugManuallyEdited) {
      setSlug(generateSlugFromDisplayName(nextName));
    }
    if (body === DEFAULT_SKILL_BODY_TEMPLATE || body.startsWith("# ")) {
      const headingLine = `# ${nextName.trim() || "技能名称"}`;
      const restIdx = body.indexOf("\n");
      if (restIdx !== -1) {
        const rest = body.slice(restIdx);
        if (rest === DEFAULT_SKILL_BODY_TEMPLATE.slice(DEFAULT_SKILL_BODY_TEMPLATE.indexOf("\n"))) {
          setBody(`${headingLine}${rest}`);
        }
      }
    }
  };

  const handleImportFile = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    try {
      const text = await readSkillFileText(file);
      const parsed = parseSkillMarkdownFile(text, file.name);
      if (parsed.name) {
        setDisplayName(parsed.name);
      } else {
        const h1 = skillHeading(parsed.body);
        if (h1) setDisplayName(h1);
      }
      if (parsed.slug) {
        setSlug(parsed.slug);
        setSlugManuallyEdited(false);
      }
      if (parsed.description) setDescription(parsed.description);
      if (parsed.tags.length > 0) setTagsRaw(parsed.tags.join(", "));
      if (parsed.body) setBody(parsed.body);
      setError(null);
      setImportNotice(`已从「${file.name}」导入技能内容，确认标识与简介后即可创建。`);
    } catch {
      setError("读取本地 Markdown 文件失败，请检查文件编码后重试。");
    }
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (descValidation.error) {
      setError(descValidation.error);
      return;
    }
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
      notifySkillsCatalogChanged();
      const createdTitle = skillDisplayTitle({ name: normalizedSlug, description: description.trim() }).title || normalizedSlug;
      toast(
        `已创建技能「${createdTitle}」，对话中自动生效，输入 /${normalizedSlug} 也可直接指定`,
        "success",
        onAskInChat
          ? {
              actionLabel: "去对话里试试",
              onAction: () =>
                onAskInChat(`请使用技能「${createdTitle}」（/${normalizedSlug}）帮我处理接下来的任务：`),
            }
          : undefined,
      );
      onCreated({ slug: normalizedSlug, description: description.trim() });
    } catch (err) {
      setError(formatSkillErrorMessage(err, "创建技能失败", { slug: normalizedSlug }));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      {confirmDialogEl}
      <Modal
        open={open}
        onOpenChange={(next) => {
          if (!next) handleRequestClose();
        }}
        title="从零新建技能"
        description={
          developerMode
            ? "创建一个保存在你个人空间中的 SKILL.md 技能，创建后可继续在工作台中补充脚本与评测用例。"
            : "创建一个属于你的专属技能，创建后可随时编辑说明或补充使用示例。"
        }
        size="lg"
      >
        <form onSubmit={(e) => void handleSubmit(e)} className="flex flex-col gap-3.5">
          {onAskInChat && (
            <Alert
              tone="info"
              density="compact"
              data-testid="create-skill-chat-guide"
              action={
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  disabled={busy}
                  onClick={() => {
                    onClose();
                    onAskInChat(CHAT_CREATE_TEMPLATES.skill);
                  }}
                >
                  <MessageSquarePlus size={13} aria-hidden="true" />
                  对话引导创建
                </Button>
              }
            >
              不熟悉编写技能指令？推荐优先使用「对话引导创建」，直接描述需求由助手帮你生成技能。
            </Alert>
          )}

          <CreateSkillImportBar
            importFileInputId={importFileInputId}
            developerMode={developerMode}
            busy={busy}
            importNotice={importNotice}
            onDismissNotice={() => setImportNotice(null)}
            onImportFile={(e) => void handleImportFile(e)}
          />

          <fieldset disabled={busy} className="flex flex-col gap-3.5">
            <Field
              label="技能名称"
              hint="填写中文名称即可，系统会自动生成唯一标识"
            >
              <Input
                value={displayName}
                onChange={(e) => handleDisplayNameChange(e.target.value)}
                placeholder="例如：周报整理助手"
              />
            </Field>
            <CreateSkillSlugField
              developerMode={developerMode}
              slug={slug}
              normalizedSlug={normalizedSlug}
              slugValid={slugValid}
              onSlugChange={(next) => {
                setSlug(next);
                setSlugManuallyEdited(next.trim().length > 0);
              }}
            />
            <Field
              label="技能简介"
              required
              hint={
                <span className="flex items-center justify-between gap-2">
                  <span>助手会在对话里根据这段简介判断是否触发该技能</span>
                  <span
                    data-testid="create-skill-desc-count"
                    className={cn(
                      "shrink-0 tabular-nums",
                      descValidation.isTooLong && "font-medium text-danger",
                    )}
                  >
                    {descValidation.length} / {MAX_SKILL_DESCRIPTION_LENGTH}
                  </span>
                </span>
              }
              error={descValidation.isTooLong ? descValidation.error : undefined}
            >
              <Input
                value={description}
                onChange={(e) => {
                  setDescription(e.target.value);
                  if (error) setError(null);
                }}
                placeholder="整理本周工作进展并输出结构化周报时使用。"
                aria-invalid={descValidation.isTooLong || undefined}
                className={cn(descValidation.isTooLong && "border-status-failed focus-visible:ring-status-failed")}
              />
            </Field>
            <Field label="标签（可选）" hint="用逗号或空格分隔，例如：办公, 周报">
              <Input
                value={tagsRaw}
                onChange={(e) => setTagsRaw(e.target.value)}
                placeholder="办公, 周报"
              />
            </Field>
            <Field label={developerMode ? "技能指令（Markdown）" : "技能指令"} required>
              <Textarea
                rows={7}
                value={body}
                onChange={(e) => setBody(e.target.value)}
                className={cn("resize-y", developerMode && "font-mono")}
              />
            </Field>
          </fieldset>

          {error && (
            <Alert tone="danger" density="compact" onDismiss={() => setError(null)}>
              {error}
            </Alert>
          )}

          <div className="flex items-center justify-end gap-2 pt-1">
            <Button variant="ghost" size="sm" onClick={handleRequestClose} disabled={busy}>
              取消
            </Button>
            <Button type="submit" variant="primary" size="sm" loading={busy} disabled={!canSubmit}>
              创建技能
            </Button>
          </div>
        </form>
      </Modal>
    </>
  );
}
