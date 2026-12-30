import { isModelDegraded, modelCostLabel } from "../../lib/cursorModelPicker";
import { isRunningInDesktopApp } from "../../lib/desktopClientEnv";
import { type ExecutionEnv, isRemotePoolModel } from "../../lib/modelExecutionEnv";
import type { PaletteRecent } from "../../lib/paletteRecents";
import type { SessionNeedsYouKind } from "../../lib/sessionStatus";
import { modKeyLabel } from "../../lib/ui/modifierKeys";
import type {
  ChatProject,
  ProjectAsset,
  PublicModel,
  Session,
  SessionSearchHit,
  UserSiteItem,
} from "../../lib/types";
import {
  type LiveActivityBucket,
  collectLiveActivity,
  liveActivityItemLabel,
} from "../sidebar/liveActivity";

/**
 * Pure model of the Ctrl/⌘K palette: which rows exist, in which group, in which
 * order. The component only renders this and wires keyboard/mouse to it.
 */

export type PaletteFilter = "all" | "project" | "session" | "file";
export const PALETTE_FILTERS: readonly { id: PaletteFilter; label: string }[] = [
  { id: "all", label: "全部" },
  { id: "project", label: "项目" },
  { id: "session", label: "会话" },
  { id: "file", label: "文件" },
];

export function nextPaletteFilter(cur: PaletteFilter, step: 1 | -1): PaletteFilter {
  const i = PALETTE_FILTERS.findIndex((f) => f.id === cur);
  const n = PALETTE_FILTERS.length;
  return PALETTE_FILTERS[(((i + step) % n) + n) % n]!.id;
}

export type PalettePrefixMode = "none" | "commands" | "models";

/**
 * 解析 ⌘K 快捷前缀：
 * - `>` 仅过滤操作命令（workspace + actions）
 * - `@` 仅过滤模型与智能体（models + agents + switch-agent）
 */
export function parsePaletteQuery(raw: string): { mode: PalettePrefixMode; term: string } {
  const trimmed = raw.trimStart();
  if (trimmed.startsWith(">")) {
    return { mode: "commands", term: trimmed.slice(1).trim() };
  }
  if (trimmed.startsWith("@")) {
    return { mode: "models", term: trimmed.slice(1).trim() };
  }
  return { mode: "none", term: trimmed.trim() };
}

export type PaletteAgentItem = {
  id: string;
  name: string;
  description?: string;
};

export type PaletteActionId =
  | "new-in-project"
  | "new-session"
  | "new-project"
  | "move-session"
  | "open-home"
  | "open-library"
  | "open-board"
  | "open-sites"
  | "open-experts"
  | "open-cluster"
  | "open-memory"
  | "open-skills"
  | "open-cron"
  | "open-connectors"
  | "open-quick-ask"
  | "open-settings"
  | "toggle-theme"
  | "toggle-pane"
  | "toggle-swarm"
  | "open-swarm-board"
  | "open-goal"
  | "switch-agent"
  | "find-in-session"
  | "share-session"
  | "open-inbox"
  | "compact-session"
  | "context-health";

const WORKSPACE_ACTION_IDS: ReadonlySet<PaletteActionId> = new Set([
  "open-library",
  "open-board",
  "open-sites",
  "open-experts",
  "open-cluster",
  "open-memory",
  "open-skills",
  "open-cron",
  "open-connectors",
  "open-quick-ask",
  "open-settings",
  "toggle-theme",
  "toggle-pane",
  "toggle-swarm",
  "open-swarm-board",
  "open-goal",
  "switch-agent",
  "find-in-session",
  "share-session",
  "open-inbox",
  "compact-session",
  "context-health",
]);

const UPGRADED_WORKSPACE_ACTION_IDS: ReadonlySet<PaletteActionId> = new Set([
  "open-library",
  "open-experts",
  "open-cluster",
  "open-memory",
  "open-skills",
  "open-cron",
  "open-connectors",
  "open-quick-ask",
]);

export type PaletteAction = { id: PaletteActionId; label: string; keywords?: string; hint?: string };

/** 供 ⌘K 展示的站点最小子集，与 UserSiteItem 完全兼容。 */
export type PaletteSiteItem = Pick<
  UserSiteItem,
  "id" | "slug" | "title"
> &
  Partial<Pick<UserSiteItem, "url" | "customDomain" | "visibility" | "hasServerApi" | "lastPublishedAt" | "updatedAt">>;

export type PaletteModelMeta = {
  label: string;
  isFlagship: boolean;
  isCurrent: boolean;
  isDegraded: boolean;
  isCloudOnly?: boolean;
  costLabel?: string;
  promoLabel?: string;
};

export type PaletteItem =
  | { kind: "project"; key: string; project: ChatProject }
  | {
      kind: "session";
      key: string;
      sessionId: string;
      title: string;
      projectId: string | null;
      /** Message-content hit: the server snippet. */
      snippet?: string;
      at?: number;
      /** 活态状态标记（待拍板 / 运行中 / 刚完成未读），用于 ⌘K 直达识别。 */
      liveBucket?: LiveActivityBucket;
      needsYouKind?: SessionNeedsYouKind;
      isSwarm?: boolean;
    }
  | { kind: "asset"; key: string; asset: ProjectAsset }
  | { kind: "site"; key: string; site: PaletteSiteItem }
  | {
      kind: "model";
      key: string;
      model: PublicModel;
      meta: PaletteModelMeta;
      disabled?: boolean;
    }
  | {
      kind: "agent";
      key: string;
      agent: PaletteAgentItem;
      isCurrent: boolean;
    }
  | { kind: "action"; key: string; action: PaletteAction }
  | { kind: "move-target"; key: string; projectId: string | null; label: string; color?: string | null };

export type PaletteGroup = { id: string; label: string; items: PaletteItem[] };

export const PALETTE_PROJECT_LIMIT = 8;
export const PALETTE_SESSION_LIMIT = 20;
export const PALETTE_LIVE_LIMIT = 6;
export const PALETTE_SITE_LIMIT = 6;
export const PALETTE_SITE_IDLE_LIMIT = 4;
export const PALETTE_MODEL_LIMIT = 8;
export const PALETTE_MODEL_IDLE_LIMIT = 5;
export const PALETTE_RECENT_FALLBACK = 5;

const norm = (s: string) => s.toLowerCase();
const ASCII_FUZZY_RE = /^[a-z0-9][a-z0-9._-]{1,}$/;
const NON_FLAGSHIP_RE = /\b(mini|nano|haiku|flash|lite|small|fast-lite)\b/i;
const FLAGSHIP_RE =
  /(opus|gpt-5|gpt5|o3\b|codex|claude[-_\s]?(?:4|sonnet[-_\s]?4)|sonnet[-_\s]?4|gemini[-_\s]?(?:2\.5|3)[-_.\s]?pro|deepseek[-_\s]?v4[-_\s]?pro|glm[-_\s]?5|qwen[-_\s]?3[-_\s]?max|grok[-_\s]?(?:4|build))/i;

const PROJECT_TEMPLATE_KEYWORDS: Record<string, string> = {
  repo: "代码 仓库 code repo",
  research: "科研 调研 论文 research",
  writing: "写作 文档 长文 writing",
  blank: "通用 blank",
};

/**
 * 即时模糊匹配打分（0 = 不匹配，分数越高越靠前）：
 * - 前缀命中 > 词边界子串 > 普通子串 > 多词全命中 > ASCII 顺序子序列模糊命中（如 gp5 → GPT-5.4）。
 */
export function fuzzyMatchScore(text: string | null | undefined, query: string): number {
  const q = query.trim();
  if (!q) return 1;
  if (!text) return 0;
  const hay = norm(text);
  const needle = norm(q);

  const exactIdx = hay.indexOf(needle);
  if (exactIdx === 0) return 100;
  if (exactIdx > 0) {
    const prev = hay[exactIdx - 1] ?? " ";
    return /[\s\-_/.·›「]/.test(prev) ? 90 : 80;
  }

  if (/\s/.test(needle)) {
    const tokens = needle.split(/\s+/);
    let tokenScore = 0;
    for (const tok of tokens) {
      const s = fuzzyMatchScore(hay, tok);
      if (s === 0) return 0;
      tokenScore += s;
    }
    return Math.round((tokenScore / tokens.length) * 0.72);
  }

  if (ASCII_FUZZY_RE.test(needle)) {
    let qi = 0;
    let consecutive = 0;
    let maxConsecutive = 0;
    let firstHit = -1;
    let lastHit = -1;
    for (let hi = 0; hi < hay.length && qi < needle.length; hi += 1) {
      if (hay[hi] === needle[qi]) {
        if (firstHit < 0) firstHit = hi;
        consecutive = lastHit === hi - 1 ? consecutive + 1 : 1;
        if (consecutive > maxConsecutive) maxConsecutive = consecutive;
        lastHit = hi;
        qi += 1;
      }
    }
    if (qi === needle.length) {
      const span = lastHit - firstHit + 1;
      if (span <= needle.length * 3 + 4) {
        return 40 + Math.min(20, maxConsecutive * 5);
      }
    }
  }
  return 0;
}

export function paletteMatches(text: string | null | undefined, q: string): boolean {
  return fuzzyMatchScore(text, q) > 0;
}

export function sessionTime(s: Session): number | undefined {
  if (typeof s.lastAt === "number") return s.lastAt;
  const t = Date.parse(s.updatedAt);
  return Number.isNaN(t) ? undefined : t;
}

/** 识别强模型/旗舰模型，仅做显式标注与置顶排序，绝不隐藏或隐式降级任何模型。 */
export function isFlagshipModel(model: PublicModel): boolean {
  const rec = model as { flagship?: unknown; tier?: unknown; display_name?: unknown };
  if (rec.flagship === true || rec.tier === "flagship") return true;
  const label = typeof rec.display_name === "string" ? rec.display_name : "";
  const combined = `${model.id} ${label}`;
  if (NON_FLAGSHIP_RE.test(combined)) return false;
  if (FLAGSHIP_RE.test(combined)) return true;
  return typeof model.cost_x === "number" && Number.isFinite(model.cost_x) && model.cost_x >= 1.5;
}

export function describePaletteModel(
  model: PublicModel,
  activeModelId?: string | null,
  executionEnv: ExecutionEnv = "cloud",
): PaletteModelMeta {
  const dn = (model as { display_name?: unknown }).display_name;
  const label = typeof dn === "string" && dn.trim() ? dn.trim() : model.id;
  const promoRaw = (model as { promo_label?: unknown }).promo_label;
  const promoLabel = typeof promoRaw === "string" && promoRaw.trim() ? promoRaw.trim() : undefined;
  return {
    label,
    isFlagship: isFlagshipModel(model),
    isCurrent: Boolean(activeModelId && model.id === activeModelId),
    isDegraded: isModelDegraded(model),
    isCloudOnly: executionEnv === "desktop" && !isRemotePoolModel(model),
    costLabel: modelCostLabel(model),
    promoLabel,
  };
}

function liveSearchKeywords(
  bucket: LiveActivityBucket | undefined,
  needsYouKind?: SessionNeedsYouKind,
  isSwarm?: boolean,
): string {
  if (!bucket) return "";
  if (bucket === "needs_you") {
    return needsYouKind === "approval"
      ? "待拍板 待我拍板 审批 权限 approval waiting live 活态"
      : "待回复 待拍板 回答 question waiting live 活态";
  }
  if (bucket === "running") {
    return isSwarm
      ? "协作中 蜂群 运行中 running streaming swarm live 活态"
      : "运行中 后台 running streaming live 活态";
  }
  return "刚完成 未读 已完成 unread done live 活态";
}

function sessionItem(
  s: Session,
  live?: { bucket: LiveActivityBucket; needsYouKind?: SessionNeedsYouKind; isSwarm?: boolean },
): PaletteItem {
  return {
    kind: "session",
    key: `session:${s.id}`,
    sessionId: s.id,
    title: s.title || "新对话",
    projectId: s.projectId ?? null,
    at: sessionTime(s),
    liveBucket: live?.bucket,
    needsYouKind: live?.needsYouKind,
    isSwarm: live?.isSwarm,
  };
}

function itemProjectId(item: PaletteItem): string | null | undefined {
  switch (item.kind) {
    case "project":
      return item.project.id;
    case "session":
      return item.projectId;
    case "asset":
      return item.asset.projectId;
    default:
      return undefined;
  }
}

function filterAllows(filter: PaletteFilter, item: PaletteItem): boolean {
  if (filter === "all") return true;
  if (filter === "project") return item.kind === "project";
  if (filter === "session") return item.kind === "session";
  return item.kind === "asset";
}

export type BuildPaletteInput = {
  query: string;
  filter: PaletteFilter;
  projects: readonly ChatProject[];
  sessions: readonly Session[];
  /** /api/sessions/search hits for this query (title or message). */
  messageHits?: readonly SessionSearchHit[];
  /** /api/project-assets?q= hits for this query. */
  assets?: readonly ProjectAsset[];
  currentProjectId: string | null;
  recents: readonly PaletteRecent[];
  actions: readonly PaletteAction[];
  /** 可选：活态会话数据源（与侧栏 LiveActivityStrip 同源）。 */
  isSending?: (id: string) => boolean;
  liveTerminal?: (
    id: string,
  ) => { lastOutcome?: string | null; lastErrorCode?: string | null } | undefined;
  sessionNeedsYou?: (id: string) => SessionNeedsYouKind | null | undefined;
  unreadIds?: ReadonlySet<string>;
  swarmSessionIds?: ReadonlySet<string>;
  /** 可选：站点列表（支持 ⌘K 直达站点详情）。 */
  sites?: readonly PaletteSiteItem[];
  /** 可选：显式模型列表与当前模型（仅在允许快速切换时展示）。 */
  models?: readonly PublicModel[];
  activeModelId?: string | null;
  canSelectModel?: boolean;
  executionEnv?: ExecutionEnv;
  /** 可选：智能体列表（支持 `@` 前缀或搜索直达切换）。 */
  agents?: readonly PaletteAgentItem[];
  activeAgentId?: string | null;
  canSelectAgent?: boolean;
};

/** Rank inside one group: projects (active, then archived), chats (live first), then files/outputs. */
function rank(item: PaletteItem): number {
  if (item.kind === "project") return item.project.archivedAt ? 3 : 0;
  if (item.kind === "session") return 1;
  return 2;
}

function liveBucketPriority(bucket: LiveActivityBucket | undefined): number {
  if (bucket === "needs_you") return 0;
  if (bucket === "running") return 1;
  if (bucket === "unread_done") return 2;
  return 3;
}

function siteTime(site: PaletteSiteItem): number {
  const raw = site.lastPublishedAt || site.updatedAt;
  if (!raw) return 0;
  const ms = Date.parse(raw);
  return Number.isNaN(ms) ? 0 : ms;
}

function buildSiteItems(sites: readonly PaletteSiteItem[] | undefined, q: string): PaletteItem[] {
  if (!sites?.length) return [];
  if (!q) {
    return sites
      .slice()
      .sort((a, b) => siteTime(b) - siteTime(a))
      .slice(0, PALETTE_SITE_IDLE_LIMIT)
      .map((site) => ({ kind: "site", key: `site:${site.slug}`, site }));
  }
  return sites
    .map((site) => {
      const hay = `${site.title} ${site.slug} ${site.customDomain ?? ""} 站点 site 网站 部署`;
      const score = fuzzyMatchScore(hay, q);
      return { site, score };
    })
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || siteTime(b.site) - siteTime(a.site))
    .slice(0, PALETTE_SITE_LIMIT)
    .map(({ site }) => ({ kind: "site", key: `site:${site.slug}`, site }));
}

function buildModelItems(
  models: readonly PublicModel[] | undefined,
  activeModelId: string | null | undefined,
  canSelectModel: boolean | undefined,
  q: string,
  idleLimit = PALETTE_MODEL_IDLE_LIMIT,
  executionEnv: ExecutionEnv = "cloud",
): PaletteItem[] {
  if (!models?.length || !canSelectModel) return [];
  const described = models.map((model, idx) => ({
    model,
    idx,
    meta: describePaletteModel(model, activeModelId, executionEnv),
  }));

  const isDisabled = (meta: PaletteModelMeta) => meta.isDegraded || Boolean(meta.isCloudOnly);

  const sortOrder = (
    a: { meta: PaletteModelMeta; idx: number; score?: number },
    b: { meta: PaletteModelMeta; idx: number; score?: number },
  ) => {
    const aDis = isDisabled(a.meta);
    const bDis = isDisabled(b.meta);
    if (aDis !== bDis) return aDis ? 1 : -1;
    if ((b.score ?? 0) !== (a.score ?? 0)) return (b.score ?? 0) - (a.score ?? 0);
    if (a.meta.isCurrent !== b.meta.isCurrent) return a.meta.isCurrent ? -1 : 1;
    if (a.meta.isFlagship !== b.meta.isFlagship) return a.meta.isFlagship ? -1 : 1;
    return a.idx - b.idx;
  };

  if (!q) {
    const usableForEnv = executionEnv === "desktop"
      ? described.filter((entry) => !entry.meta.isCloudOnly)
      : described;
    const pool = usableForEnv.length > 0 ? usableForEnv : described;
    return pool
      .slice()
      .sort(sortOrder)
      .slice(0, idleLimit)
      .map(({ model, meta }) => ({
        kind: "model",
        key: `model:${model.id}`,
        model,
        meta,
        disabled: isDisabled(meta),
      }));
  }

  return described
    .map((entry) => {
      const hay = `${entry.meta.label} ${entry.model.id} ${entry.model.engine ?? ""} ${
        entry.meta.isFlagship ? "旗舰 flagship 强模型" : ""
      } 模型 model 切换`;
      const score = fuzzyMatchScore(hay, q);
      return { ...entry, score };
    })
    .filter((entry) => entry.score > 0)
    .sort(sortOrder)
    .slice(0, PALETTE_MODEL_LIMIT)
    .map(({ model, meta }) => ({
      kind: "model",
      key: `model:${model.id}`,
      model,
      meta,
      disabled: isDisabled(meta),
    }));
}

function buildAgentItems(
  agents: readonly PaletteAgentItem[] | undefined,
  activeAgentId: string | null | undefined,
  canSelectAgent: boolean | undefined,
  q: string,
): PaletteItem[] {
  if (!agents?.length || !canSelectAgent) return [];
  const list = agents.map((agent, idx) => ({
    agent,
    idx,
    isCurrent: Boolean(activeAgentId && agent.id === activeAgentId),
    score: q ? fuzzyMatchScore(`${agent.name} ${agent.id} ${agent.description ?? ""} 专家 智能体 agent`, q) : 1,
  }));
  return list
    .filter((entry) => entry.score > 0)
    .sort(
      (a, b) =>
        b.score - a.score ||
        Number(b.isCurrent) - Number(a.isCurrent) ||
        a.idx - b.idx,
    )
    .slice(0, PALETTE_MODEL_LIMIT)
    .map(({ agent, isCurrent }) => ({
      kind: "agent",
      key: `agent:${agent.id}`,
      agent,
      isCurrent,
    }));
}

function appendActionGroups(
  groups: PaletteGroup[],
  actions: readonly PaletteAction[],
  q: string,
  alwaysIncludeNewProject: boolean,
): void {
  const hasUpgradedWorkspace = actions.some((a) => UPGRADED_WORKSPACE_ACTION_IDS.has(a.id));
  const matchedActions = actions.filter(
    (a) =>
      (alwaysIncludeNewProject && a.id === "new-project") ||
      paletteMatches(`${a.label} ${a.keywords ?? ""} ${a.hint ?? ""}`, q),
  );

  if (hasUpgradedWorkspace) {
    const workspaceActions = matchedActions.filter((a) => WORKSPACE_ACTION_IDS.has(a.id));
    const generalActions = matchedActions.filter((a) => !WORKSPACE_ACTION_IDS.has(a.id));
    if (workspaceActions.length) {
      groups.push({
        id: "workspace",
        label: "工作区入口",
        items: workspaceActions.map((a) => ({ kind: "action", key: `action:${a.id}`, action: a })),
      });
    }
    if (generalActions.length) {
      groups.push({
        id: "actions",
        label: "操作",
        items: generalActions.map((a) => ({ kind: "action", key: `action:${a.id}`, action: a })),
      });
    }
  } else if (matchedActions.length) {
    groups.push({
      id: "actions",
      label: "操作",
      items: matchedActions.map((a) => ({ kind: "action", key: `action:${a.id}`, action: a })),
    });
  }
}

export function buildPaletteGroups(input: BuildPaletteInput): PaletteGroup[] {
  const parsed = parsePaletteQuery(input.query);
  const q = parsed.term;
  const groups: PaletteGroup[] = [];

  // `>` 快捷前缀：仅过滤操作命令
  if (parsed.mode === "commands") {
    appendActionGroups(groups, input.actions, q, false);
    return groups;
  }

  // `@` 快捷前缀：仅过滤模型与智能体
  if (parsed.mode === "models") {
    const modelItems = buildModelItems(
      input.models,
      input.activeModelId,
      input.canSelectModel,
      q,
      PALETTE_MODEL_LIMIT,
      input.executionEnv,
    );
    if (modelItems.length) {
      groups.push({ id: "models", label: "切换模型", items: modelItems });
    }
    const agentItems = buildAgentItems(
      input.agents,
      input.activeAgentId,
      input.canSelectAgent,
      q,
    );
    if (agentItems.length) {
      groups.push({ id: "agents", label: "专家", items: agentItems });
    }
    const switchAgentAction = input.actions.find(
      (a) =>
        a.id === "switch-agent" &&
        (!q || paletteMatches(`${a.label} ${a.keywords ?? ""} ${a.hint ?? ""}`, q)),
    );
    if (switchAgentAction && agentItems.length === 0) {
      groups.push({
        id: "agents",
        label: "专家",
        items: [{ kind: "action", key: `action:${switchAgentAction.id}`, action: switchAgentAction }],
      });
    }
    return groups;
  }

  // Empty-query recents intentionally mix types before filtering.
  const includeSessions = !q || input.filter === "all" || input.filter === "session";
  const sessions = includeSessions ? input.sessions : [];
  const projectById = new Map(input.projects.map((p) => [p.id, p]));
  const sessionById = new Map((!q || input.messageHits?.length ? sessions : []).map((s) => [s.id, s]));

  const liveSummary = collectLiveActivity({
    sessions,
    projects: input.projects,
    isSending: input.isSending,
    liveTerminal: input.liveTerminal,
    sessionNeedsYou: input.sessionNeedsYou,
    unreadIds: input.unreadIds,
    swarmSessionIds: input.swarmSessionIds,
  });
  const liveBySessionId = new Map(
    liveSummary.items.map((item) => [
      item.session.id,
      {
        bucket: item.bucket,
        needsYouKind: item.needsYouKind,
        isSwarm: item.isSwarm,
      },
    ]),
  );

  if (!q) {
    const shownLiveIds = new Set<string>();
    if (liveSummary.total > 0 && (input.filter === "all" || input.filter === "session")) {
      const liveItems = liveSummary.items.slice(0, PALETTE_LIVE_LIMIT).map((item) => {
        shownLiveIds.add(item.session.id);
        return sessionItem(item.session, {
          bucket: item.bucket,
          needsYouKind: item.needsYouKind,
          isSwarm: item.isSwarm,
        });
      });
      groups.push({ id: "live", label: "进行中与待处理", items: liveItems });
    }

    const recentItems: PaletteItem[] = [];
    for (const r of input.recents) {
      if (r.kind === "project") {
        const p = projectById.get(r.id);
        if (p) recentItems.push({ kind: "project", key: `project:${p.id}`, project: p });
      } else {
        if (shownLiveIds.has(r.id)) continue;
        const s = sessionById.get(r.id);
        if (s) recentItems.push(sessionItem(s, liveBySessionId.get(s.id)));
      }
    }
    if (recentItems.length === 0) {
      if (input.filter === "project") {
        const activeProjects = input.projects
          .filter((p) => !p.archivedAt)
          .slice(0, PALETTE_PROJECT_LIMIT);
        for (const p of activeProjects) {
          recentItems.push({ kind: "project", key: `project:${p.id}`, project: p });
        }
      } else {
        // First use: no recents yet → the latest chats are the best guess.
        const latest = input.sessions
          .filter((s) => !s.archived && !shownLiveIds.has(s.id))
          .sort((a, b) => (sessionTime(b) ?? 0) - (sessionTime(a) ?? 0))
          .slice(0, PALETTE_RECENT_FALLBACK);
        recentItems.push(...latest.map((s) => sessionItem(s, liveBySessionId.get(s.id))));
      }
    }
    const shown = recentItems.filter((it) => filterAllows(input.filter, it));
    if (shown.length) groups.push({ id: "recent", label: "最近", items: shown });
  } else {
    const items: PaletteItem[] = [];
    // Projects by name (+ template keywords), archived ones last.
    const projects = (input.filter === "all" || input.filter === "project" ? input.projects : [])
      .map((p) => {
        const extra = p.template ? (PROJECT_TEMPLATE_KEYWORDS[p.template] ?? "") : "";
        const score = fuzzyMatchScore(`${p.name} ${extra}`, q);
        return { p, score };
      })
      .filter((entry) => entry.score > 0)
      .sort(
        (a, b) =>
          Number(!!a.p.archivedAt) - Number(!!b.p.archivedAt) ||
          b.score - a.score,
      )
      .slice(0, PALETTE_PROJECT_LIMIT);
    for (const { p } of projects) items.push({ kind: "project", key: `project:${p.id}`, project: p });

    // Chats by title or live status keywords (client side), live/newest first, archived last.
    const titleHits = sessions
      .map((s) => {
        const live = liveBySessionId.get(s.id);
        const liveKw = live ? liveSearchKeywords(live.bucket, live.needsYouKind, live.isSwarm) : "";
        const titleScore = fuzzyMatchScore(s.title, q);
        const kwScore = liveKw ? Math.round(fuzzyMatchScore(liveKw, q) * 0.7) : 0;
        const score = Math.max(titleScore, kwScore);
        return { s, live, score };
      })
      .filter((entry) => entry.score > 0)
      .sort(
        (a, b) =>
          Number(!!a.s.archived) - Number(!!b.s.archived) ||
          liveBucketPriority(a.live?.bucket) - liveBucketPriority(b.live?.bucket) ||
          b.score - a.score ||
          (sessionTime(b.s) ?? 0) - (sessionTime(a.s) ?? 0),
      )
      .slice(0, PALETTE_SESSION_LIMIT);
    const seen = new Set<string>();
    for (const { s, live } of titleHits) {
      seen.add(s.id);
      items.push(sessionItem(s, live));
    }
    // Chats by message content (server), deduped against title hits.
    for (const h of includeSessions ? input.messageHits ?? [] : []) {
      if (seen.has(h.sessionId)) continue;
      seen.add(h.sessionId);
      const local = sessionById.get(h.sessionId);
      const live = liveBySessionId.get(h.sessionId);
      items.push({
        kind: "session",
        key: `session:${h.sessionId}`,
        sessionId: h.sessionId,
        title: local?.title || h.title || "新对话",
        projectId: (local ? local.projectId : h.projectId) ?? null,
        snippet: h.kind === "message" ? h.snippet : undefined,
        at: h.matchedAt,
        liveBucket: live?.bucket,
        needsYouKind: live?.needsYouKind,
        isSwarm: live?.isSwarm,
      });
    }
    // Files and outputs (server, across all projects).
    for (const a of input.assets ?? []) items.push({ kind: "asset", key: `asset:${a.id}`, asset: a });

    const visible = items.filter((it) => filterAllows(input.filter, it));
    const byRank = (list: PaletteItem[]) => list.sort((a, b) => rank(a) - rank(b));
    const cur = input.currentProjectId;
    const curProject = cur ? projectById.get(cur) : undefined;
    if (curProject) {
      const mine = visible.filter((it) => itemProjectId(it) === cur);
      const rest = visible.filter((it) => itemProjectId(it) !== cur);
      if (mine.length) groups.push({ id: "current", label: `当前项目 · ${curProject.name}`, items: byRank(mine) });
      if (rest.length) groups.push({ id: "other", label: "其他", items: byRank(rest) });
    } else if (visible.length) {
      groups.push({ id: "results", label: "搜索结果", items: byRank(visible) });
    }
  }

  if (input.filter === "all") {
    const siteItems = buildSiteItems(input.sites, q);
    if (siteItems.length) {
      groups.push({ id: "sites", label: "站点", items: siteItems });
    }

    const modelItems = buildModelItems(
      input.models,
      input.activeModelId,
      input.canSelectModel,
      q,
      PALETTE_MODEL_IDLE_LIMIT,
      input.executionEnv,
    );
    if (modelItems.length) {
      groups.push({ id: "models", label: "切换模型", items: modelItems });
    }

    if (q) {
      const agentItems = buildAgentItems(input.agents, input.activeAgentId, input.canSelectAgent, q);
      if (agentItems.length) {
        groups.push({ id: "agents", label: "专家", items: agentItems });
      }
    }

    appendActionGroups(groups, input.actions, q, true);
  }
  return groups;
}

/** Step two of 「移动当前会话到…」: every active project except the chat's own, plus 未分类. */
export function buildMoveTargets(
  projects: readonly ChatProject[],
  session: Pick<Session, "projectId" | "title">,
  query: string,
): PaletteGroup[] {
  const q = query.trim();
  const items: PaletteItem[] = [];
  for (const p of projects) {
    if (p.archivedAt || p.id === (session.projectId ?? null) || !paletteMatches(p.name, q)) continue;
    items.push({ kind: "move-target", key: `move:${p.id}`, projectId: p.id, label: p.name, color: p.color });
  }
  if (session.projectId && paletteMatches("未分类", q)) {
    items.push({ kind: "move-target", key: "move:none", projectId: null, label: "未分类" });
  }
  return [{ id: "move", label: `把「${session.title || "新对话"}」移动到…`, items }];
}

export function flattenPalette(groups: readonly PaletteGroup[]): PaletteItem[] {
  return groups.flatMap((g) => g.items);
}

/** 供 CommandPalette 渲染活态会话胶囊文字使用。 */
export function paletteLiveLabel(item: Extract<PaletteItem, { kind: "session" }>): string | null {
  if (!item.liveBucket) return null;
  return liveActivityItemLabel({
    bucket: item.liveBucket,
    needsYouKind: item.needsYouKind,
    isSwarm: item.isSwarm,
  });
}

function appendSwarmAndContextActions(
  out: PaletteAction[],
  opts: Parameters<typeof paletteActions>[0],
): void {
  if (opts.canCompactSession) {
    out.push({ id: "compact-session", label: "压缩当前会话上下文", keywords: "compact /compact 压缩 瘦身 上下文 清理 减负", hint: "/compact" });
  }
  if (opts.canOpenContextHealth) {
    out.push({ id: "context-health", label: "查看上下文健康", keywords: "context /context health 上下文 体检 水位 成分", hint: "/context" });
  }
  if (opts.canTogglePane) {
    out.push({ id: "toggle-pane", label: "切换工作台面板", keywords: "workbench pane panel 工作台 面板 文件 预览 产出", hint: "工作台" });
  }
  if (opts.canToggleSwarm) {
    out.push({
      id: "toggle-swarm",
      label: opts.swarmModeActive ? "关闭蜂群协作模式（切回单模型）" : "开启蜂群协作模式",
      keywords: "swarm mode toggle 蜂群 多代理 协作 单兵 单模型 模式 开关",
      hint: opts.swarmModeActive ? "当前：蜂群" : "当前：单模型",
    });
  }
  if (opts.canOpenSwarmBoard) {
    out.push({ id: "open-swarm-board", label: "打开蜂群协作看板", keywords: "swarm board 蜂群 看板 讨论板 抽屉", hint: "蜂群看板" });
  }
  if (opts.canOpenGoal) {
    out.push({ id: "open-goal", label: "创建长期目标", keywords: "goal 目标 长期任务 自动推进 规划", hint: "长期目标" });
  }
}
export function paletteActions(opts: {
  query: string;
  currentProject: Pick<ChatProject, "id" | "name"> | null;
  canNewInProject: boolean;
  canMoveSession: boolean;
  canOpenHome: boolean;
  canOpenLibrary?: boolean;
  canOpenBoard: boolean;
  canOpenSites?: boolean;
  canOpenExperts?: boolean;
  canOpenCluster?: boolean;
  canOpenManage?: boolean;
  canOpenQuickAsk?: boolean;
  canOpenSettings?: boolean;
  isDesktopApp?: boolean;
  canToggleTheme?: boolean;
  canTogglePane?: boolean;
  canToggleSwarm?: boolean;
  swarmModeActive?: boolean;
  canOpenSwarmBoard?: boolean;
  canOpenGoal?: boolean;
  canSwitchAgent?: boolean;
  canFindInSession?: boolean;
  canShareSession?: boolean;
  canOpenInbox?: boolean;
  canCompactSession?: boolean;
  canOpenContextHealth?: boolean;
}): PaletteAction[] {
  const parsed = parsePaletteQuery(opts.query);
  // `>` / `@` 快捷前缀模式下不把检索词拼进「新建项目「xxx」」，防止任意 `>命令` 误命中新建项目。
  const q = parsed.mode === "none" ? parsed.term : "";
  const out: PaletteAction[] = [];
  if (opts.currentProject && opts.canNewInProject) {
    out.push({
      id: "new-in-project",
      label: `新建会话于「${opts.currentProject.name}」`,
      keywords: "新建会话 new chat",
    });
  } else {
    out.push({ id: "new-session", label: "新建会话", keywords: "new chat" });
  }
  if (opts.canMoveSession) out.push({ id: "move-session", label: "移动当前会话到…", keywords: "move 项目" });
  if (opts.currentProject && opts.canOpenHome) {
    out.push({ id: "open-home", label: "打开项目主页", keywords: `home ${opts.currentProject.name}` });
  }
  if (opts.canOpenLibrary) {
    out.push({
      id: "open-library",
      label: "打开资料库",
      keywords: "library files outputs 资料库 文件 产出 文档",
      hint: "资料库",
    });
  }
  if (opts.canOpenBoard) {
    out.push({
      id: "open-board",
      label: "打开我的任务",
      keywords: "board kanban 我的任务 任务看板 看板 任务 定时任务 事件触发",
      hint: "我的任务",
    });
  }
  if (opts.canOpenSites) {
    out.push({
      id: "open-sites",
      label: "打开网站",
      keywords: "sites website 站点工作区 站点 网站 部署",
      hint: "网站",
    });
  }
  if (opts.canOpenExperts) {
    out.push({
      id: "open-experts",
      label: "专家",
      keywords: "experts agents 专家 专家团 助手 智能体 发现 召唤",
      hint: "专家",
    });
  }
  if (opts.canOpenCluster) {
    out.push({
      id: "open-cluster",
      label: "打开常驻 Agent 集群",
      keywords: "cluster resident agent 常驻集群 集群 画布 拓扑 多代理 巡检",
      hint: "常驻集群",
    });
  }
  if (opts.canOpenManage) {
    out.push(
      {
        id: "open-memory",
        label: "记忆管理",
        keywords: "memory 记忆 设置 长期记忆 关于我",
        hint: "设置 · 记忆",
      },
      {
        id: "open-skills",
        label: "技能",
        keywords: "skills 技能 技能库 工作流",
        hint: "技能",
      },
      {
        id: "open-cron",
        label: "定时任务",
        keywords: "cron schedule 定时 计划任务 自动运行 自动化 我的任务",
        hint: "我的任务",
      },
      {
        id: "open-connectors",
        label: "插件",
        keywords: "connectors plugins 插件 连接器 mcp",
        hint: "插件",
      },
    );
  }
  if (opts.canOpenQuickAsk) {
    out.push({ id: "open-quick-ask", label: "打开快问小窗", keywords: "quick ask 快问 支线 小窗 速问", hint: "支线快问" });
  }
  appendSwarmAndContextActions(out, opts);
  if (opts.canSwitchAgent) {
    out.push({ id: "switch-agent", label: "切换专家", keywords: "agent expert switch 专家 智能体 助手 角色", hint: "@" });
  }
  if (opts.canFindInSession) {
    out.push({ id: "find-in-session", label: "会话内查找", keywords: "find search ctrl+f cmd+f 查找 搜索 消息", hint: `${modKeyLabel()}F` });
  }
  if (opts.canShareSession) {
    out.push({ id: "share-session", label: "分享会话", keywords: "share session link 分享 链接 公开", hint: "分享" });
  }
  if (opts.canOpenInbox) {
    out.push({ id: "open-inbox", label: "打开消息通知", keywords: "inbox notification message 站内信 通知 消息", hint: "消息通知" });
  }
  if (opts.canToggleTheme) {
    out.push({ id: "toggle-theme", label: "切换明暗主题", keywords: "theme dark light 主题 深色 浅色 夜间 外观", hint: "外观" });
  }
  if (opts.canOpenSettings) {
    const desktopKeywords = opts.isDesktopApp
      ? " desktop server profile update 桌面版设置 桌面端设置 桌面设置 切换服务器 服务器 更新 我的电脑 本机工作区"
      : "";
    out.push({
      id: "open-settings",
      label: "打开设置",
      keywords: `settings preferences 设置 偏好 账号 快捷键 模型${desktopKeywords}`,
      hint: "偏好设置",
    });
  }
  out.push({
    id: "new-project",
    label: q ? `新建项目「${q}」` : "新建项目…",
    // 桌面版新建项目可直接选择本机文件夹：搜「文件夹」也能找到。
    keywords: isRunningInDesktopApp()
      ? "new project 新建项目 打开文件夹 本机文件夹 open folder"
      : "new project 新建项目",
    ...(isRunningInDesktopApp() ? { hint: "可关联本机文件夹" } : {}),
  });
  return out;
}
