import type { ChatProject, Session, SessionSearchHit } from "../../lib/types";
import {
  DEFAULT_PROJECT_ID,
  DEFAULT_PROJECT_NAME,
  GROUP_HEADER_HEIGHT,
  GROUP_HEADER_HEIGHT_TOUCH,
  HINT_ROW_HEIGHT,
  PROJECT_ROW_HEIGHT,
  PROJECT_ROW_HEIGHT_TOUCH,
  SEARCH_HIT_HEIGHT,
  SESSION_ROW_HEIGHT,
  SESSION_ROW_HEIGHT_TOUCH,
} from "./constants";
import { groupSessionsByRecency, sortSessionsRunningThenUpdated } from "./runningOrder";

export type SidebarViewMode = "projects" | "recent";

/**
 * 空态提示行的变体：
 * - `empty-all`：零会话且零项目（新用户）——整个列表只剩这一块引导（说明 + 新建会话 + 新建项目），
 *   不再渲染「项目 +」「未分类 0」骨架（审计 S-13）；「已归档」开关照常保留，它是归档会话唯一的入口；
 * - `empty-list`：整个活动列表一条会话都没有但已有项目（全部归档 / 建了项目还没聊）——未分类空态叠大 CTA。
 * 空项目、别处有会话时的空未分类不再占「暂无会话」行（UI-1）：计数 0 已经说明，项目行自带新建入口。
 */
export type EmptyHintVariant = "empty-all" | "empty-list" | "initial-error";

const INITIAL_SKELETON_ROWS = 5;

export type FlatItem =
  | {
      kind: "header";
      key: string;
      label: string;
      height: number;
      collapsible?: boolean;
      collapsed?: boolean;
      count?: number;
    }
  | {
      kind: "session";
      key: string;
      session: Session;
      indent?: boolean;
      /** 最近视图下平铺展示所属项目微胶囊。 */
      showProjectChip?: boolean;
      height: number;
    }
  | {
      kind: "project";
      key: string;
      project: ChatProject;
      count: number;
      collapsed: boolean;
      runningCount: number;
      /** 组内刚完成未查看数量（折叠项目行绿色角标）；缺省视为 0。 */
      unreadDoneCount?: number;
      /** 是否在行顶绘制「项目 / 历史会话」分区发丝分隔线（与项目区拉开视觉层次）。 */
      separated?: boolean;
      height: number;
    }
  | {
      kind: "hint";
      key: string;
      text: string;
      height: number;
      projectId?: string;
      variant?: EmptyHintVariant;
    }
  | { kind: "skeleton"; key: string; index: number; height: number }
  | { kind: "searchHit"; key: string; hit: SessionSearchHit; height: number }
  | { kind: "archivedToggle"; key: string; count: number; expanded: boolean; height: number }
  /** 项目会话超过上限时的「查看全部」行（进项目主页）。 */
  | { kind: "more"; key: string; projectId: string; count: number; height: number };

export type FlattenInput = {
  searching: boolean;
  showProjects: boolean;
  pinned: Session[];
  projects: ChatProject[];
  projectSessions: Map<string, Session[]>;
  sessions: Session[];
  ungroupedGroups: [string, Session[]][];
  collapsedProjectIds?: Set<string>;
  archived: Session[];
  archivedExpanded: boolean;
  archivedLoading?: boolean;
  searchHits: SessionSearchHit[];
  searchRemote: "idle" | "loading" | "empty" | "error";
  localEmpty: boolean;
  /** 组内运行中计数（折叠项目行提示）；缺省视为 0。排序在调用方完成。 */
  isRunning?: (s: Session) => boolean;
  /** 组内刚完成未查看计数（折叠项目行绿标提示）；缺省视为 0。 */
  isUnreadDone?: (s: Session) => boolean;
  /** 列表视图模式：「项目」树或「最近」时间流；缺省为 "projects"。 */
  viewMode?: SidebarViewMode;
  /** 最近视图时间分桶使用的当前时间戳（毫秒），缺省为 Date.now()。 */
  nowMs?: number;
  /** 触屏（hover:none）：带按钮的分组标题行升到 44px，给触控靶留位（S-04）。 */
  coarsePointer?: boolean;
  /** 真实项目展开时最多列几条（其余走「查看全部」）；缺省不限（没有项目主页可去时）。 */
  projectLimit?: number;
  /** 当前会话：所在项目收起或它排在上限之外时仍单独列出，选中态不会从侧栏消失。 */
  activeId?: string;
  /** 首次会话列表拉取状态：冷启无本地缓存时渲染骨架或失败重试，避免闪现「还没有会话」。 */
  initialListStatus?: "loading" | "ready" | "error";
  /** 「项目」整个大组是否收起（Manus 2.0 折叠分组；收起时仅保留标题行与右侧操作）。 */
  projectsSectionCollapsed?: boolean;
};

function virtualDefaultProject(count: number): ChatProject {
  return {
    id: DEFAULT_PROJECT_ID,
    name: DEFAULT_PROJECT_NAME,
    sortOrder: Number.MAX_SAFE_INTEGER,
    createdAt: 0,
    updatedAt: 0,
    sessionCount: count,
  };
}

function countWhere(list: readonly Session[], pred?: (s: Session) => boolean): number {
  if (!pred || list.length === 0) return 0;
  let n = 0;
  for (const s of list) if (pred(s)) n += 1;
  return n;
}

export function flattenSidebarItems(input: FlattenInput): FlatItem[] {
  const items: FlatItem[] = [];
  // 桌面紧凑 36px / 触屏 44px 触控靶（SIDEBAR-R1）。
  const SESSION_H = input.coarsePointer ? SESSION_ROW_HEIGHT_TOUCH : SESSION_ROW_HEIGHT;
  const PROJECT_H = input.coarsePointer ? PROJECT_ROW_HEIGHT_TOUCH : PROJECT_ROW_HEIGHT;

  if (input.searching) {
    for (const [label, list] of input.ungroupedGroups) {
      if (label)
        items.push({ kind: "header", key: `h-${label}`, label, height: GROUP_HEADER_HEIGHT });
      for (const s of list) {
        items.push({ kind: "session", key: `s-${s.id}`, session: s, height: SESSION_H });
      }
    }
    if (input.searchRemote === "loading") {
      items.push({
        kind: "hint",
        key: "search-loading",
        text: "正在搜索消息…",
        height: HINT_ROW_HEIGHT,
      });
    } else if (input.searchRemote === "error") {
      items.push({
        kind: "hint",
        key: "search-error",
        text: "消息搜索失败",
        height: HINT_ROW_HEIGHT,
      });
    } else if (input.searchRemote === "empty" && input.searchHits.length === 0) {
      items.push({
        kind: "hint",
        key: "search-empty-msg",
        text: input.localEmpty ? "没有匹配的会话" : "没有匹配的消息内容",
        height: HINT_ROW_HEIGHT,
      });
    }
    if (input.searchHits.length > 0) {
      items.push({
        kind: "header",
        key: "h-msg-hits",
        label: "消息内容匹配",
        height: GROUP_HEADER_HEIGHT,
      });
      for (const hit of input.searchHits) {
        items.push({
          kind: "searchHit",
          key: `hit-${hit.sessionId}-${hit.matchedAt}`,
          hit,
          height: SEARCH_HIT_HEIGHT,
        });
      }
    }
    if (items.length === 0 && input.localEmpty) {
      items.push({
        kind: "hint",
        key: "search-empty",
        text: "没有匹配的会话",
        height: HINT_ROW_HEIGHT,
      });
    }
    return items;
  }

  const isRecentView = input.viewMode === "recent";

  const noCachedSessions = input.sessions.length === 0 && input.archived.length === 0;
  if (noCachedSessions && input.initialListStatus === "loading") {
    for (let i = 0; i < INITIAL_SKELETON_ROWS; i += 1) {
      items.push({ kind: "skeleton", key: `init-skeleton-${i}`, index: i, height: SESSION_H });
    }
    return items;
  }
  if (noCachedSessions && input.initialListStatus === "error") {
    items.push({
      kind: "hint",
      key: "initial-error",
      text: "会话列表加载失败",
      height: HINT_ROW_HEIGHT,
      variant: "initial-error",
    });
    items.push({
      kind: "archivedToggle",
      key: "archived-toggle",
      count: 0,
      expanded: input.archivedExpanded,
      height: PROJECT_H,
    });
    return items;
  }

  if (input.pinned.length > 0) {
    items.push({ kind: "header", key: "h-pinned", label: "置顶", height: GROUP_HEADER_HEIGHT });
    for (const s of input.pinned) {
      items.push(
        isRecentView
          ? { kind: "session", key: `s-${s.id}`, session: s, indent: false, showProjectChip: true, height: SESSION_H }
          : { kind: "session", key: `s-${s.id}`, session: s, height: SESSION_H },
      );
    }
  }

  // 整个活动列表为空（新用户 / 全部归档）才叠大 CTA；否则空分组只占一行普通提示（S-01）。
  const listEmpty = !input.sessions.some((s) => !s.archived);

  // 零会话且零项目：只渲染一块引导空态，不再摆「项目 +」「未分类 0」骨架（S-13）。
  // 「已归档」开关在下面照常追加——归档列表按需拉取，此刻计数 0 不代表真没有。
  const brandNew = listEmpty && (!input.showProjects || input.projects.length === 0);
  if (brandNew) {
    items.push({
      kind: "hint",
      key: "empty-all",
      text: "还没有会话",
      height: HINT_ROW_HEIGHT,
      variant: "empty-all",
    });
  }

  if (!brandNew && isRecentView) {
    const pinnedIds = new Set(input.pinned.map((s) => s.id));
    const recentRaw = input.sessions.filter((s) => !s.archived && !pinnedIds.has(s.id));
    if (listEmpty && input.pinned.length === 0) {
      items.push({
        kind: "hint",
        key: "recent-empty",
        text: "暂无会话",
        height: HINT_ROW_HEIGHT,
        variant: "empty-list",
      });
    } else if (recentRaw.length > 0) {
      const runningIds = new Set<string>();
      if (input.isRunning) {
        for (const s of recentRaw) {
          if (input.isRunning(s)) runningIds.add(s.id);
        }
      }
      const orderedRecent = sortSessionsRunningThenUpdated(recentRaw, runningIds);
      const recencyGroups = groupSessionsByRecency(orderedRecent, input.nowMs);
      for (const [label, list] of recencyGroups) {
        items.push({
          kind: "header",
          key: `h-recent-${label}`,
          label,
          height: GROUP_HEADER_HEIGHT,
        });
        for (const s of list) {
          items.push({
            kind: "session",
            key: `s-${s.id}`,
            session: s,
            indent: false,
            showProjectChip: true,
            height: SESSION_H,
          });
        }
      }
    }
  }

  if (!brandNew && !isRecentView && input.showProjects) {
    const projectsGroupCollapsed = Boolean(input.projectsSectionCollapsed);
    items.push({
      kind: "header",
      key: "h-projects",
      label: "项目",
      collapsible: true,
      collapsed: projectsGroupCollapsed,
      count: input.projects.length,
      // 「项目」标题行右侧有「新建项目」IconButton：触屏下按钮升到 44px，行高同步（S-04）。
      height: input.coarsePointer ? GROUP_HEADER_HEIGHT_TOUCH : GROUP_HEADER_HEIGHT,
    });
    if (!projectsGroupCollapsed) {
      // Displayed children exclude pinned rows; project totals include them.
      const counts = new Map<string, number>();
      for (const { projectId, archived } of input.sessions) {
        if (!archived && projectId != null) counts.set(projectId, (counts.get(projectId) ?? 0) + 1);
      }
      for (const p of input.projects) {
        const kids = input.projectSessions.get(p.id) ?? [];
        const count = counts.get(p.id) ?? 0;
        const collapsed = input.collapsedProjectIds?.has(p.id) ?? false;
        items.push({
          kind: "project",
          key: `p-${p.id}`,
          project: p,
          count,
          collapsed,
          runningCount: countWhere(kids, input.isRunning),
          unreadDoneCount: countWhere(kids, input.isUnreadDone),
          height: PROJECT_H,
        });
        // 收起 = 0 条、展开 = 至多 projectLimit 条；当前会话落在外面时补在末尾。
        const limit = collapsed ? 0 : (input.projectLimit ?? kids.length);
        const shown = kids.slice(0, limit);
        const active = kids.find((s, i) => i >= limit && s.id === input.activeId);
        if (active) shown.push(active);
        for (const s of shown) {
          items.push({ kind: "session", key: `s-${s.id}`, session: s, indent: true, height: SESSION_H });
        }
        if (!collapsed && kids.length > limit) {
          items.push({ kind: "more", key: `more-${p.id}`, projectId: p.id, count, height: SESSION_H });
        }
      }
    }
  }

  if (!brandNew && !isRecentView) {
    const defaultKids = input.ungroupedGroups.flatMap(([, list]) => list);
    const defaultCollapsed = input.collapsedProjectIds?.has(DEFAULT_PROJECT_ID) ?? false;
    const separated = Boolean(input.showProjects);
    items.push({
      kind: "project",
      key: `p-${DEFAULT_PROJECT_ID}`,
      project: virtualDefaultProject(defaultKids.length),
      count: defaultKids.length,
      collapsed: defaultCollapsed,
      runningCount: countWhere(defaultKids, input.isRunning),
      unreadDoneCount: countWhere(defaultKids, input.isUnreadDone),
      separated,
      height: separated ? PROJECT_H + 12 : PROJECT_H,
    });
    if (!defaultCollapsed) {
      if (listEmpty) {
        items.push({
          kind: "hint",
          key: `p-empty-${DEFAULT_PROJECT_ID}`,
          text: "暂无会话",
          height: HINT_ROW_HEIGHT,
          variant: "empty-list",
        });
      }
      for (const s of defaultKids) {
        items.push({
          kind: "session",
          key: `s-${s.id}`,
          session: s,
          indent: true,
          height: SESSION_H,
        });
      }
    }
  }

  items.push({
    kind: "archivedToggle",
    key: "archived-toggle",
    count: input.archived.length,
    expanded: input.archivedExpanded,
    height: PROJECT_H,
  });
  if (input.archivedExpanded) {
    if (input.archivedLoading) {
      items.push({
        kind: "hint",
        key: "archived-loading",
        text: "正在加载已归档…",
        height: HINT_ROW_HEIGHT,
      });
    } else if (input.archived.length === 0) {
      items.push({
        kind: "hint",
        key: "archived-empty",
        text: "没有已归档的会话",
        height: HINT_ROW_HEIGHT,
      });
    }
    for (const s of input.archived) {
      items.push({ kind: "session", key: `s-${s.id}`, session: s, height: SESSION_H });
    }
  }

  return items;
}

export function itemOffsets(items: FlatItem[]): number[] {
  const out = [0];
  let acc = 0;
  for (const it of items) {
    acc += it.height;
    out.push(acc);
  }
  return out;
}

export function findIndexAtOffset(offsets: number[], y: number): number {
  if (offsets.length < 2) return 0;
  let lo = 0;
  let hi = offsets.length - 2;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (offsets[mid] <= y) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}
