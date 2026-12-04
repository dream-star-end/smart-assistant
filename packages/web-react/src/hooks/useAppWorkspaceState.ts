import { useCallback, useState } from "react";
import type { AuthMode } from "../components/AuthGate";
import { normalizeManageTab } from "../lib/manageTabs";
import { TASKBOARD_ENABLED } from "../lib/taskboardFeature";
import type { Session, UserSiteItem } from "../lib/types";
import {
  readLocationRoute,
  parseSessionPath,
  parseProjectPath,
  parseSitesPath,
  parseLibraryPath,
  parseExpertsPath,
  parsePluginsSkillsPath,
  parseAutomationsPath,
  parseMemoryPath,
  parseMarketPath,
  parseLegacyMarketTab,
  parseLegacyMarketKind,
  resolveLegacyMarketRedirect,
  parseBoardView,
  preferredBoardView,
  parseBoardTicket,
  parseBoardTicketType,
  type BoardViewParam,
  type MarketRouteKind,
  type MarketRouteTab,
  type PluginsSkillsRouteTab,
  type ProjectRoute,
} from "./useAppRoute";

/** Route-derived workspace state; read location on every render, not just mount. */
export function useAppWorkspaceState() {
  // P7 最小路由（无路由库）：特判页（demo / reset-password / desktop/enroll）与启动深链
  // （会话 /s/<id> + 面板 ?panel=）的解析见 readLocationRoute；此后 URL 是状态的 replaceState 单向镜像。
  const urlRoute = readLocationRoute(location);
  const { params, demo, resetToken, desktopEnroll, studio, routingEnabled } = urlRoute;
  const hasSiteInvite = Boolean(params.get("siteInvite")?.trim());
  const hasExplicitWorkspacePath =
    routingEnabled &&
    ((TASKBOARD_ENABLED && location.pathname === "/board") ||
      parseSitesPath(location.pathname) !== null ||
      hasSiteInvite ||
      parseLibraryPath(location.pathname) ||
      parseExpertsPath(location.pathname) ||
      parsePluginsSkillsPath(location.pathname) !== null ||
      parseAutomationsPath(location.pathname) ||
      parseMemoryPath(location.pathname) ||
      parseMarketPath(location.pathname) !== null ||
      parseProjectPath(location.pathname) !== null);
  // 旧启动深链 ?panel=manage 自动映射到对应入口（memory→设置中心记忆, skills→/skills, connectors→/plugins, cron→我的任务定时页）。
  const legacyManageTab =
    routingEnabled && !hasExplicitWorkspacePath && urlRoute.panel === "manage"
      ? normalizeManageTab(params.get("tab"))
      : null;
  // 旧 /market 或 ?panel=market (非 publish/review/installed) 自动重定向到 /experts | /skills | /plugins。
  const legacyMarketRedirect = routingEnabled
    ? resolveLegacyMarketRedirect(location.pathname, params)
    : null;
  // 旧启动深链 ?panel=market&tab=publish|review|installed 自动归一化进入能力发布/审核工坊。
  const legacyMarket =
    routingEnabled && !hasExplicitWorkspacePath && !legacyMarketRedirect && urlRoute.panel === "market";
  // OCV5-1025：直接访问 /memory 或旧 ?panel=manage&tab=memory 统一打开设置中心「记忆」分区；
  // 直接访问 /automations 或旧 ?panel=manage&tab=cron 统一打开「我的任务」定时任务页（/board?view=scheduled）。
  const initialSettingsMemory =
    routingEnabled && (parseMemoryPath(location.pathname) || legacyManageTab === "memory");
  const legacyAutomationsEntry =
    routingEnabled && (parseAutomationsPath(location.pathname) || legacyManageTab === "cron");
  // 会话深链恢复未决标记：resolve 前 useSessionList 暂停"自动选中上次会话"
  // （URL 指定 > 最近会话）；resolve/放弃后置 null。
  const [pendingRouteSession, setPendingRouteSession] = useState<string | null>(() =>
    routingEnabled && !legacyManageTab && !legacyMarket && !legacyMarketRedirect
      ? parseSessionPath(location.pathname)
      : null,
  );
  // 「我的任务」并列工作区（整段替换 <main>）。boot 自 /board 或旧 /automations 定时入口。
  const [boardOpen, setBoardOpenState] = useState(
    () =>
      TASKBOARD_ENABLED &&
      routingEnabled &&
      (location.pathname === "/board" || legacyAutomationsEntry),
  );
  // 站点工作区（/sites 或 /sites/<slug>）：并列工作区。
  const [sitesOpen, setSitesOpenState] = useState(
    () => routingEnabled && (parseSitesPath(location.pathname) !== null || hasSiteInvite),
  );
  const [activeSiteSlug, setActiveSiteSlug] = useState<string | null>(() =>
    routingEnabled ? (parseSitesPath(location.pathname)?.slug ?? null) : null,
  );
  // 资料库（/library）、专家（/experts）、插件/技能（/plugins | /skills）：并列全屏工作区。
  const [libraryOpen, setLibraryOpenState] = useState(
    () => routingEnabled && parseLibraryPath(location.pathname),
  );
  const [expertsOpen, setExpertsOpenState] = useState(
    () => routingEnabled && (parseExpertsPath(location.pathname) || legacyMarketRedirect === "experts"),
  );
  const initialPluginsTab: PluginsSkillsRouteTab | null = routingEnabled
    ? (parsePluginsSkillsPath(location.pathname) ??
      (legacyMarketRedirect === "skills"
        ? "skills"
        : legacyMarketRedirect === "plugins"
          ? "plugins"
          : legacyManageTab === "skills"
            ? "skills"
            : legacyManageTab === "connectors"
              ? "plugins"
              : null))
    : null;
  const [pluginsSkillsOpen, setPluginsSkillsOpenState] = useState(() => initialPluginsTab !== null);
  const [pluginsSkillsTab, setPluginsSkillsTab] = useState<PluginsSkillsRouteTab>(
    () => initialPluginsTab ?? "plugins",
  );
  const [automationsOpen, setAutomationsOpenState] = useState(
    () => !TASKBOARD_ENABLED && legacyAutomationsEntry,
  );
  const [memoryOpen, setMemoryOpenState] = useState(false);
  const initialMarketTab: MarketRouteTab | null =
    routingEnabled && !legacyMarketRedirect
      ? (parseMarketPath(location.pathname) ??
        (legacyMarket ? parseLegacyMarketTab(params.get("tab")) : null))
      : null;
  const [marketOpen, setMarketOpenState] = useState(() => initialMarketTab !== null);
  const [marketTab, setMarketTab] = useState<MarketRouteTab>(() => initialMarketTab ?? "browse");
  const [marketBrowseKind, setMarketBrowseKind] = useState<MarketRouteKind>(
    () => (routingEnabled ? parseLegacyMarketKind(params.get("kind")) : null) ?? "skill",
  );
  // 项目主页(/p/<id>[/<tab>])：并列工作区。null = 不在项目主页。
  const [projectHome, setProjectHome] = useState<ProjectRoute | null>(null);
  // 启动深链 /p/<id> 的未决目标：等项目列表到达再打开(useAppRoute),不存在则回 /。
  const [pendingRouteProject, setPendingRouteProject] = useState<ProjectRoute | null>(() =>
    routingEnabled ? parseProjectPath(location.pathname) : null,
  );
  // 所有「去对话 / 去任务面板 / 去站点 / 去资料库 / 去插件与技能 / 去自动化 / 去记忆 / 去能力市场」的入口都经这里：切工作区即离开其余并列工作区。
  // 用户主动导航也作废未决的 /p/<id> 深链恢复(否则列表迟到后会把人拽回项目主页)。
  const setBoardOpen = useCallback((open: boolean) => {
    setBoardOpenState(open);
    setSitesOpenState(false);
    setActiveSiteSlug(null);
    setLibraryOpenState(false);
    setExpertsOpenState(false);
    setPluginsSkillsOpenState(false);
    setAutomationsOpenState(false);
    setMemoryOpenState(false);
    setMarketOpenState(false);
    setProjectHome(null);
    setPendingRouteProject(null);
  }, []);
  const openSites = useCallback((slug: string | null = null) => {
    setSitesOpenState(true);
    setActiveSiteSlug(slug);
    setBoardOpenState(false);
    setLibraryOpenState(false);
    setExpertsOpenState(false);
    setPluginsSkillsOpenState(false);
    setAutomationsOpenState(false);
    setMemoryOpenState(false);
    setMarketOpenState(false);
    setProjectHome(null);
    setPendingRouteProject(null);
  }, []);
  const openLibrary = useCallback(() => {
    setLibraryOpenState(true);
    setExpertsOpenState(false);
    setPluginsSkillsOpenState(false);
    setAutomationsOpenState(false);
    setMemoryOpenState(false);
    setMarketOpenState(false);
    setBoardOpenState(false);
    setSitesOpenState(false);
    setActiveSiteSlug(null);
    setProjectHome(null);
    setPendingRouteProject(null);
  }, []);
  const openExperts = useCallback(() => {
    setExpertsOpenState(true);
    setLibraryOpenState(false);
    setPluginsSkillsOpenState(false);
    setAutomationsOpenState(false);
    setMemoryOpenState(false);
    setMarketOpenState(false);
    setBoardOpenState(false);
    setSitesOpenState(false);
    setActiveSiteSlug(null);
    setProjectHome(null);
    setPendingRouteProject(null);
  }, []);
  const openPluginsSkills = useCallback((tab: PluginsSkillsRouteTab = "plugins") => {
    setPluginsSkillsTab(tab);
    setPluginsSkillsOpenState(true);
    setExpertsOpenState(false);
    setAutomationsOpenState(false);
    setMemoryOpenState(false);
    setMarketOpenState(false);
    setLibraryOpenState(false);
    setBoardOpenState(false);
    setSitesOpenState(false);
    setActiveSiteSlug(null);
    setProjectHome(null);
    setPendingRouteProject(null);
  }, []);
  const [boardView, setBoardView] = useState<BoardViewParam>(() =>
    TASKBOARD_ENABLED && legacyAutomationsEntry
      ? "scheduled"
      : routingEnabled
        ? parseBoardView(params, preferredBoardView())
        : preferredBoardView(),
  );
  const openAutomations = useCallback(() => {
    if (TASKBOARD_ENABLED) {
      setBoardView("scheduled");
      setBoardOpen(true);
      return;
    }
    setAutomationsOpenState(true);
    setExpertsOpenState(false);
    setPluginsSkillsOpenState(false);
    setMemoryOpenState(false);
    setMarketOpenState(false);
    setLibraryOpenState(false);
    setBoardOpenState(false);
    setSitesOpenState(false);
    setActiveSiteSlug(null);
    setProjectHome(null);
    setPendingRouteProject(null);
  }, [setBoardOpen]);
  const openMemory = useCallback(() => {
    setMemoryOpenState(true);
    setExpertsOpenState(false);
    setAutomationsOpenState(false);
    setPluginsSkillsOpenState(false);
    setMarketOpenState(false);
    setLibraryOpenState(false);
    setBoardOpenState(false);
    setSitesOpenState(false);
    setActiveSiteSlug(null);
    setProjectHome(null);
    setPendingRouteProject(null);
  }, []);
  const openMarket = useCallback((tab: MarketRouteTab = "browse", kind?: MarketRouteKind) => {
    setMarketTab(tab);
    if (kind) setMarketBrowseKind(kind);
    setMarketOpenState(true);
    setExpertsOpenState(false);
    setMemoryOpenState(false);
    setAutomationsOpenState(false);
    setPluginsSkillsOpenState(false);
    setLibraryOpenState(false);
    setBoardOpenState(false);
    setSitesOpenState(false);
    setActiveSiteSlug(null);
    setProjectHome(null);
    setPendingRouteProject(null);
  }, []);
  const [boardTicketId, setBoardTicketId] = useState<string | null>(() =>
    routingEnabled ? parseBoardTicket(params) : null,
  );
  const [boardTicketType, setBoardTicketType] = useState(() =>
    routingEnabled ? parseBoardTicketType(params) : null,
  );
  // 视图态：home=营销首页,app=登录页/工作区。启动静默续期成功（useAuth onBootAuthed）
  // 直接置 app,失败停在 home。
  const [view, setView] = useState<"home" | "app">(
    resetToken || desktopEnroll || hasSiteInvite ? "app" : "home",
  );
  // AuthGate 初始模式：「免费开始」=register，顶栏「登录」=login，重置链接=reset。
  const [authMode, setAuthMode] = useState<AuthMode>(resetToken ? "reset" : "login");
  return {
    urlRoute, params, demo, resetToken, desktopEnroll, studio, routingEnabled,
    initialSettingsMemory,
    pendingRouteSession, setPendingRouteSession, boardOpen, setBoardOpen, setBoardOpenState,
    sitesOpen, setSitesOpenState, activeSiteSlug, setActiveSiteSlug, openSites,
    libraryOpen, setLibraryOpenState, openLibrary,
    expertsOpen, setExpertsOpenState, openExperts,
    pluginsSkillsOpen, setPluginsSkillsOpenState, pluginsSkillsTab, setPluginsSkillsTab, openPluginsSkills,
    automationsOpen, setAutomationsOpenState, openAutomations,
    memoryOpen, setMemoryOpenState, openMemory,
    marketOpen, setMarketOpenState, marketTab, setMarketTab, marketBrowseKind, setMarketBrowseKind, openMarket,
    projectHome, setProjectHome, pendingRouteProject, setPendingRouteProject, boardView, setBoardView,
    boardTicketId, setBoardTicketId, boardTicketType, setBoardTicketType, view,
    setView, authMode, setAuthMode,
  };
}

export function resolveSiteEditTarget(
  site: UserSiteItem,
  sessions: readonly Session[],
  customPrompt?: string,
): { sessionId: string | null; prompt: string } {
  const isOwner = (site.accessRole ?? "owner") === "owner";
  const rawOrigin = isOwner ? (site.originSessionId ?? "") : "";
  const peerId = rawOrigin.includes(":dm:") ? rawOrigin.split(":dm:").pop()! : rawOrigin;
  const match = peerId
    ? sessions.find((s) => s.id === peerId || s.id === rawOrigin)
    : undefined;
  if (customPrompt) {
    return {
      sessionId: match?.id ?? null,
      prompt: customPrompt,
    };
  }
  if (!isOwner) {
    return {
      sessionId: null,
      prompt: `请协同开发站点「${site.title}」（slug: ${site.slug}）。如当前工作区尚未拉取该站点文件，请先运行 \`oc-site pull ${site.slug} ./${site.slug}\` 获取最新线上代码，完成修改后运行 \`oc-site publish ./${site.slug} --slug ${site.slug}\` 重新发布：`,
    };
  }
  return {
    sessionId: match?.id ?? null,
    prompt: match
      ? `请继续修改已部署的站点「${site.title}」（${site.slug}）：`
      : `请修改并重新发布已部署的站点「${site.title}」（slug: ${site.slug}，如需先拉取线上文件可运行 \`oc-site pull ${site.slug} ./${site.slug}\`）：`,
  };
}
