import { describe, expect, it } from "vitest";
import type { ChatProject, Session } from "../../lib/types";
import {
  DEFAULT_PROJECT_ID,
  GROUP_HEADER_HEIGHT,
  GROUP_HEADER_HEIGHT_TOUCH,
  HINT_ROW_HEIGHT,
  SESSION_ROW_HEIGHT,
} from "./constants";
import { flattenSidebarItems } from "./flattenItems";

function session(over: Partial<Session> & { id: string }): Session {
  return {
    title: `会话 ${over.id}`,
    ownerUserId: "u1",
    updatedAt: new Date().toISOString(),
    messageCount: 1,
    ...over,
  };
}

function project(over: Partial<ChatProject> & { id: string; name: string }): ChatProject {
  return {
    sortOrder: 0,
    createdAt: 1,
    updatedAt: 1,
    sessionCount: 0,
    ...over,
  };
}

describe("flattenSidebarItems empty project hints", () => {
  it("项目计数含置顶、不含归档，项目多时只遍历一次归属", () => {
    const projects = Array.from({ length: 60 }, (_, i) => project({ id: String(i), name: String(i) }));
    let lookups = 0;
    const sessions = Array.from({ length: 600 }, (_, i) => {
      const row = session({ id: String(i), pinned: i < 60, archived: i >= 540 });
      return Object.defineProperty(row, "projectId", { get() { lookups++; return String(i % 60); } });
    });
    const items = flattenSidebarItems({
      searching: false, showProjects: true, pinned: sessions.slice(0, 60), projects,
      sessions, projectSessions: new Map(), ungroupedGroups: [], archived: [],
      archivedExpanded: false, searchHits: [], searchRemote: "idle", localEmpty: false,
    });
    const counts = items.flatMap((item) =>
      item.kind === "project" && item.project.id !== DEFAULT_PROJECT_ID ? [item.count] : [],
    );
    expect(counts).toEqual(projects.map(() => 9));
    expect(lookups).toBeLessThanOrEqual(sessions.length * 2);
  });

  // UI-1：空项目不再占一行「暂无会话 新建会话」（体验官截图里每个空项目都多一行）；计数 0 已经说明，
  // 项目行自带「+」/ 菜单「新建会话」。原用例「空非默认项目 hint 带 projectId」锁的是被删掉的那一行。
  it("展开的空项目只有项目行，不再跟一行「暂无会话」", () => {
    const items = flattenSidebarItems({
      searching: false,
      showProjects: true,
      pinned: [],
      projects: [project({ id: "p-work", name: "工作" })],
      projectSessions: new Map([["p-work", []]]),
      sessions: [],
      ungroupedGroups: [],
      archived: [],
      archivedExpanded: false,
      searchHits: [],
      searchRemote: "idle",
      localEmpty: true,
    });
    expect(items.some((i) => i.kind === "hint" && i.key === "p-empty-p-work")).toBe(false);
    expect(items.find((i) => i.kind === "project" && i.project.id === "p-work")).toMatchObject({ collapsed: false });
  });

  it("默认未分类空 hint 不带 projectId", () => {
    const items = flattenSidebarItems({
      searching: false,
      showProjects: true,
      pinned: [],
      projects: [project({ id: "p-work", name: "工作" })],
      projectSessions: new Map([["p-work", []]]),
      sessions: [],
      ungroupedGroups: [],
      archived: [],
      archivedExpanded: false,
      searchHits: [],
      searchRemote: "idle",
      localEmpty: true,
    });
    const def = items.find((i) => i.kind === "hint" && i.key === `p-empty-${DEFAULT_PROJECT_ID}`);
    expect(def).toMatchObject({ kind: "hint", text: "暂无会话" });
    expect(def && def.kind === "hint" ? def.projectId : "missing").toBeUndefined();
  });

  // S-13：零会话零项目此前仍渲染「项目 +」「未分类 0」「已归档 0」骨架，首屏像损坏的列表而不是引导。
  describe("零会话零项目的引导空态（S-13）", () => {
    const base = {
      searching: false,
      pinned: [],
      projectSessions: new Map<string, Session[]>(),
      sessions: [],
      ungroupedGroups: [] as [string, Session[]][],
      archived: [],
      archivedExpanded: false,
      searchHits: [],
      searchRemote: "idle" as const,
      localEmpty: true,
    };

    it("有项目功能但没有项目：只剩一条 empty-all 提示 + 已归档开关", () => {
      const items = flattenSidebarItems({ ...base, showProjects: true, projects: [] });
      expect(items.map((i) => i.kind)).toEqual(["hint", "archivedToggle"]);
      expect(items[0]).toMatchObject({ kind: "hint", key: "empty-all", variant: "empty-all", text: "还没有会话" });
    });

    it("没有项目功能（showProjects=false）同样走引导空态", () => {
      const items = flattenSidebarItems({ ...base, showProjects: false, projects: [] });
      expect(items.map((i) => i.kind)).toEqual(["hint", "archivedToggle"]);
    });

    it("已展开「已归档」且有归档会话：引导块之下照常列出归档", () => {
      const arc = session({ id: "s-arc", archived: true });
      const items = flattenSidebarItems({
        ...base,
        showProjects: true,
        projects: [],
        archived: [arc],
        archivedExpanded: true,
      });
      expect(items.map((i) => i.kind)).toEqual(["hint", "archivedToggle", "session"]);
    });

    it("有项目但零会话：不是引导空态，仍是项目头 + 项目行 + 未分类 empty-list", () => {
      const items = flattenSidebarItems({
        ...base,
        showProjects: true,
        projects: [project({ id: "p-a", name: "甲" })],
      });
      expect(items.some((i) => i.kind === "hint" && i.variant === "empty-all")).toBe(false);
      expect(items.some((i) => i.kind === "header" && i.label === "项目")).toBe(true);
      expect(items.some((i) => i.kind === "hint" && i.variant === "empty-list")).toBe(true);
    });
  });

  it("有会话的项目不生成空 hint", () => {
    const s = session({ id: "s1", projectId: "p-work" });
    const items = flattenSidebarItems({
      searching: false,
      showProjects: true,
      pinned: [],
      projects: [project({ id: "p-work", name: "工作" })],
      projectSessions: new Map([["p-work", [s]]]),
      sessions: [s],
      ungroupedGroups: [],
      archived: [],
      archivedExpanded: false,
      searchHits: [],
      searchRemote: "idle",
      localEmpty: false,
    });
    expect(items.some((i) => i.kind === "hint" && i.key === "p-empty-p-work")).toBe(false);
  });

  // S-01：只有整个活动列表为空时未分类才出 empty-list（叠大 CTA）；UI-1 起空项目不再出提示行。
  it("整个列表为空：只有未分类的 empty-list，空项目没有提示行", () => {
    const items = flattenSidebarItems({
      searching: false,
      showProjects: true,
      pinned: [],
      projects: [project({ id: "p-a", name: "甲" }), project({ id: "p-b", name: "乙" })],
      projectSessions: new Map(),
      sessions: [],
      ungroupedGroups: [],
      archived: [],
      archivedExpanded: false,
      searchHits: [],
      searchRemote: "idle",
      localEmpty: true,
    });
    const hints = items.filter((i) => i.kind === "hint");
    expect(hints.map((h) => (h.kind === "hint" ? h.variant : ""))).toEqual(["empty-list"]);
    for (const h of hints) expect(h.height).toBe(HINT_ROW_HEIGHT);
  });

  it("别处有会话时，空未分类与空项目都不出提示行", () => {
    const s = session({ id: "s1", projectId: "p-a" });
    const items = flattenSidebarItems({
      searching: false,
      showProjects: true,
      pinned: [],
      projects: [project({ id: "p-a", name: "甲" }), project({ id: "p-b", name: "乙" })],
      projectSessions: new Map([["p-a", [s]]]),
      sessions: [s],
      ungroupedGroups: [],
      archived: [],
      archivedExpanded: false,
      searchHits: [],
      searchRemote: "idle",
      localEmpty: false,
    });
    expect(items.filter((i) => i.kind === "hint")).toHaveLength(0);
  });
});

// UI-1：项目展开最多列 5 条，其余走「查看全部」进项目主页；当前会话不因收起 / 超出上限从侧栏消失。
describe("flattenSidebarItems 项目会话上限与当前会话", () => {
  const p = project({ id: "p-big", name: "大项目" });
  const kids = Array.from({ length: 7 }, (_, i) => session({ id: `k${i}`, projectId: "p-big" }));
  const base = {
    searching: false,
    showProjects: true,
    pinned: [],
    projects: [p],
    projectSessions: new Map([["p-big", kids]]),
    sessions: kids,
    ungroupedGroups: [] as [string, Session[]][],
    archived: [],
    archivedExpanded: false,
    searchHits: [],
    searchRemote: "idle" as const,
    localEmpty: false,
  };
  const shownIds = (items: ReturnType<typeof flattenSidebarItems>) =>
    items.flatMap((i) => (i.kind === "session" ? [i.session.id] : []));

  it("展开时只列前 5 条，末尾一行「查看全部」带总数", () => {
    const items = flattenSidebarItems({ ...base, projectLimit: 5 });
    expect(shownIds(items)).toEqual(["k0", "k1", "k2", "k3", "k4"]);
    const more = items.findIndex((i) => i.kind === "more");
    expect(items[more]).toMatchObject({ kind: "more", projectId: "p-big", count: 7, height: SESSION_ROW_HEIGHT });
    expect(items[more - 1]).toMatchObject({ kind: "session", session: { id: "k4" } });
  });

  it("不足上限不出「查看全部」；没有上限（无项目主页）时全部列出", () => {
    const few = flattenSidebarItems({ ...base, projectLimit: 10 });
    expect(shownIds(few)).toHaveLength(7);
    expect(few.some((i) => i.kind === "more")).toBe(false);
    const all = flattenSidebarItems(base);
    expect(shownIds(all)).toHaveLength(7);
    expect(all.some((i) => i.kind === "more")).toBe(false);
  });

  it("当前会话排在上限之外时补在末尾，「查看全部」仍在", () => {
    const items = flattenSidebarItems({ ...base, projectLimit: 5, activeId: "k6" });
    expect(shownIds(items)).toEqual(["k0", "k1", "k2", "k3", "k4", "k6"]);
    expect(items.some((i) => i.kind === "more")).toBe(true);
  });

  it("项目收起时只留当前会话这一行，没有「查看全部」", () => {
    const collapsedProjectIds = new Set(["p-big"]);
    expect(shownIds(flattenSidebarItems({ ...base, projectLimit: 5, collapsedProjectIds }))).toEqual([]);
    const items = flattenSidebarItems({ ...base, projectLimit: 5, collapsedProjectIds, activeId: "k3" });
    expect(shownIds(items)).toEqual(["k3"]);
    expect(items.some((i) => i.kind === "more")).toBe(false);
  });
});

// S-04：触屏下「项目」标题行右侧的 IconButton 升到 44px，标题行高必须同步，否则按钮溢出盖到上一行。
describe("flattenSidebarItems 触屏标题行高", () => {
  const base = {
    searching: false,
    showProjects: true,
    pinned: [session({ id: "s-pin", pinned: true })],
    projects: [project({ id: "p-a", name: "甲" })],
    projectSessions: new Map<string, Session[]>(),
    sessions: [],
    ungroupedGroups: [] as [string, Session[]][],
    archived: [],
    archivedExpanded: false,
    searchHits: [],
    searchRemote: "idle" as const,
    localEmpty: true,
  };

  it("coarsePointer 时「项目」header 为 44px，其他 header 保持 32px", () => {
    const items = flattenSidebarItems({ ...base, coarsePointer: true });
    const headers = items.filter((i) => i.kind === "header");
    const byLabel = new Map(headers.map((h) => [h.kind === "header" ? h.label : "", h.height]));
    expect(byLabel.get("项目")).toBe(GROUP_HEADER_HEIGHT_TOUCH);
    expect(byLabel.get("置顶")).toBe(GROUP_HEADER_HEIGHT);
  });

  it("桌面（缺省）时「项目」header 仍为 32px", () => {
    const items = flattenSidebarItems(base);
    const projectsHeader = items.find((i) => i.kind === "header" && i.label === "项目");
    expect(projectsHeader?.height).toBe(GROUP_HEADER_HEIGHT);
  });

  it("projectsSectionCollapsed=true 时保留「项目」折叠头与计数，隐藏全部项目行，保留下方未分类会话", () => {
    const sIn = session({ id: "s-in", projectId: "p-a" });
    const sOut = session({ id: "s-out" });
    const items = flattenSidebarItems({
      ...base,
      pinned: [],
      projects: [project({ id: "p-a", name: "甲" }), project({ id: "p-b", name: "乙" })],
      projectSessions: new Map([["p-a", [sIn]]]),
      sessions: [sIn, sOut],
      ungroupedGroups: [["", [sOut]]],
      localEmpty: false,
      projectsSectionCollapsed: true,
    });
    const projectsHeader = items.find((i) => i.kind === "header" && i.key === "h-projects");
    expect(projectsHeader).toMatchObject({
      kind: "header",
      label: "项目",
      collapsible: true,
      collapsed: true,
      count: 2,
    });
    expect(items.some((i) => i.kind === "project" && i.project.id === "p-a")).toBe(false);
    expect(items.some((i) => i.kind === "project" && i.project.id === "p-b")).toBe(false);
    expect(items.some((i) => i.kind === "session" && i.session.id === "s-in")).toBe(false);
    expect(items.some((i) => i.kind === "project" && i.project.id === DEFAULT_PROJECT_ID)).toBe(true);
    expect(items.some((i) => i.kind === "session" && i.session.id === "s-out")).toBe(true);
  });
});

describe("flattenSidebarItems 项目未读计数与「最近」时间流视图", () => {
  const now = new Date(2026, 10, 20, 16, 0, 0);
  const nowMs = now.getTime();
  const base = {
    searching: false,
    showProjects: true,
    pinned: [] as Session[],
    projects: [project({ id: "p-a", name: "项目甲" })],
    projectSessions: new Map<string, Session[]>(),
    sessions: [] as Session[],
    ungroupedGroups: [] as [string, Session[]][],
    archived: [] as Session[],
    archivedExpanded: false,
    searchHits: [],
    searchRemote: "idle" as const,
    localEmpty: false,
    nowMs,
  };

  it("projects 视图为真实项目和未分类组填充 unreadDoneCount", () => {
    const s1 = session({ id: "s1", projectId: "p-a" });
    const s2 = session({ id: "s2", projectId: "p-a" });
    const s3 = session({ id: "s3" });
    const unreadSet = new Set(["s1", "s3"]);
    const items = flattenSidebarItems({
      ...base,
      projectSessions: new Map([["p-a", [s1, s2]]]),
      sessions: [s1, s2, s3],
      ungroupedGroups: [["", [s3]]],
      isUnreadDone: (s) => unreadSet.has(s.id),
    });

    const pRow = items.find((i) => i.kind === "project" && i.project.id === "p-a");
    const defRow = items.find((i) => i.kind === "project" && i.project.id === DEFAULT_PROJECT_ID);
    expect(pRow).toMatchObject({ kind: "project", unreadDoneCount: 1 });
    expect(defRow).toMatchObject({ kind: "project", unreadDoneCount: 1 });
  });

  it("recent 视图按 置顶 -> 今天/昨天/近7天/更早 拍平，会话无缩进且带 showProjectChip", () => {
    const sPinned = session({
      id: "s-pin",
      pinned: true,
      projectId: "p-a",
      updatedAt: new Date(2026, 10, 10, 10, 0, 0).toISOString(),
    });
    const sTodayRun = session({
      id: "s-today-run",
      projectId: "p-a",
      updatedAt: new Date(2026, 10, 20, 9, 0, 0).toISOString(),
    });
    const sTodayNew = session({
      id: "s-today-new",
      updatedAt: new Date(2026, 10, 20, 15, 0, 0).toISOString(),
    });
    const sYest = session({
      id: "s-yest",
      projectId: "p-a",
      updatedAt: new Date(2026, 10, 19, 18, 0, 0).toISOString(),
    });
    const sOld = session({
      id: "s-old",
      updatedAt: new Date(2026, 10, 1, 10, 0, 0).toISOString(),
    });
    const sArc = session({ id: "s-arc", archived: true });

    const items = flattenSidebarItems({
      ...base,
      viewMode: "recent",
      pinned: [sPinned],
      sessions: [sPinned, sTodayNew, sTodayRun, sYest, sOld],
      archived: [sArc],
      archivedExpanded: true,
      isRunning: (s) => s.id === "s-today-run",
    });

    // 不出现项目树头或项目行
    expect(items.some((i) => i.kind === "project")).toBe(false);
    expect(items.map((i) => (i.kind === "header" ? `H:${i.label}` : i.kind === "session" ? `S:${i.session.id}` : i.kind))).toEqual([
      "H:置顶",
      "S:s-pin",
      "H:今天",
      "S:s-today-run",
      "S:s-today-new",
      "H:昨天",
      "S:s-yest",
      "H:更早",
      "S:s-old",
      "archivedToggle",
      "S:s-arc",
    ]);

    const recentSessionRow = items.find((i) => i.kind === "session" && i.session.id === "s-today-run");
    expect(recentSessionRow).toMatchObject({ indent: false, showProjectChip: true });
  });

  it("recent 视图零会话零项目走 empty-all；有项目零会话走 empty-list", () => {
    const brandNew = flattenSidebarItems({
      ...base,
      viewMode: "recent",
      projects: [],
      sessions: [],
      localEmpty: true,
    });
    expect(brandNew.map((i) => i.kind)).toEqual(["hint", "archivedToggle"]);
    expect(brandNew[0]).toMatchObject({ variant: "empty-all" });

    const hasProjectOnly = flattenSidebarItems({
      ...base,
      viewMode: "recent",
      projects: [project({ id: "p-a", name: "项目甲" })],
      sessions: [],
      localEmpty: true,
    });
    expect(hasProjectOnly.map((i) => i.kind)).toEqual(["hint", "archivedToggle"]);
    expect(hasProjectOnly[0]).toMatchObject({ variant: "empty-list" });
  });

  it("P1 UX-1: 冷启动无缓存会话时 loading 渲染 5 行骨架不闪现 empty-all，error 展示失败与重试提示", () => {
    const loadingItems = flattenSidebarItems({
      ...base,
      viewMode: "recent",
      projects: [],
      sessions: [],
      localEmpty: true,
      initialListStatus: "loading",
    });
    expect(loadingItems.every((i) => i.kind === "skeleton")).toBe(true);
    expect(loadingItems).toHaveLength(5);
    expect(loadingItems.some((i) => i.kind === "hint" && i.variant === "empty-all")).toBe(false);

    const errorItems = flattenSidebarItems({
      ...base,
      viewMode: "recent",
      projects: [],
      sessions: [],
      localEmpty: true,
      initialListStatus: "error",
    });
    expect(errorItems.map((i) => i.kind)).toEqual(["hint", "archivedToggle"]);
    expect(errorItems[0]).toMatchObject({
      kind: "hint",
      key: "initial-error",
      variant: "initial-error",
      text: "会话列表加载失败",
    });
  });
});
